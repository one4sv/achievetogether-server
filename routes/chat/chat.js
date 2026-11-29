import { authenticateUser } from "../../middleware/token.js";
import multer from "multer";
import { broadcastNewMessage, broadcastMessageRead, broadcastMessageEdited, broadcastVoiceListened } from "../../realtime/ws.js";
import crypto from "crypto";
import path from "path";
import { BotInit } from "../../services/bot.js";
import resolveOriginalRedirect from "../../utils/resolveRedirect.js";
import { getChatMessages } from "../../utils/getChatMessages.js";
import { canAccessMessage } from "../../utils/messageAccess.js";
import { originalAssetUrl } from "../system/private-assets.js";
import { hasServerPermission } from "../../utils/hasPermission.js";
import { PERMS } from "../../config/permissions.js";
import { sharedEntityPreview } from "../../utils/sharedEntity.js";
import { CHAT_MEDIA_LIMIT, chatAttachmentStorage } from "../../utils/chatMediaLimit.js";
import { voiceMetadata, voiceFields } from "../../utils/voiceMetadata.js";

export default function (app, supabase) {
  const upload = multer({ storage: chatAttachmentStorage, limits: { files: 20, fileSize: CHAT_MEDIA_LIMIT, fieldSize: 2 * 1024 * 1024 } });
  const parseAttachments = (req, res, next) => {
    upload.array("files")(req, res, error => {
      if (error?.code === "LIMIT_FILE_SIZE" || error?.code === "CHAT_TOTAL_FILE_SIZE") {
        return res.status(413).json({ success: false, code: "CHAT_FILE_LIMIT", error: "Вложения одного сообщения не должны превышать 50 МБ суммарно" });
      }
      next(error);
    });
  };

  app.get("/chat", (req, res) => {
    res.send("Chat api is working...");
  });

  // Search the entire visible history of one conversation, independently of the loaded window.
  app.get("/chat/search/:id", authenticateUser(supabase), async (req, res) => {
    const actor = req.user?.id;
    const chatId = req.params.id;
    const query = typeof req.query.q === "string" ? req.query.q.trim() : "";
    const before = req.query.before ? Number(req.query.before) : null;
    if (!actor) return res.sendStatus(401);
    if (!/^\d+$/.test(chatId) || !query || query.length > 200 || query.includes("\0") ||
        (before !== null && (!Number.isSafeInteger(before) || before <= 0))) return res.sendStatus(400);
    try {
      const { data: member, error: memberError } = await supabase.from("chat_members")
        .select("is_blocked").eq("chat_id", chatId).eq("user_id", actor).maybeSingle();
      if (memberError) throw memberError;
      if (!member || member.is_blocked) return res.sendStatus(403);
      const like = "%" + query.replace(/[\\%_]/g, character => "\\" + character) + "%";
      let request = supabase.from("messages")
        .select("id,sender_id,content,created_at")
        .eq("chat_id", chatId).eq("is_system", false)
        .not("hidden", "cs", `{"${actor}"}`).ilike("content", like)
        .order("id", { ascending: false }).limit(101);
      if (before !== null) request = request.lt("id", before);
      const { data, error } = await request;
      if (error) throw error;
      const rows = (data || []).slice(0, 100);
      const ids = [...new Set(rows.map(row => row.sender_id).filter(Boolean))];
      const authors = ids.length ? await supabase.from("users").select("id,username,nick").in("id", ids) : {data: []};
      if (authors.error) throw authors.error;
      const byId = new Map((authors.data || []).map(user => [user.id, user]));
      return res.json({success: true, messages: rows.map(row => ({
        ...row, sender_name: byId.get(row.sender_id)?.username || null,
        sender_nick: byId.get(row.sender_id)?.nick || null, files: [], is_system: false
      })), next: (data || []).length > 100 ? rows.at(-1).id : null});
    } catch (error) {
      console.error("Chat history search", error);
      return res.sendStatus(500);
    }
  });

  // ====================== GET /chat/:nick ======================
  app.get("/chat/:nick", authenticateUser(supabase), async (req, res) => {
    if (!req.user?.id) return res.status(401).json({ success: false, error: "Не авторизован" });
    const { id } = req.user;
    const chatWithNick = req.params.nick;
    const limit = req.query.limit;
    const beforeId = req.query.beforeId;
    const aroundId = req.query.aroundId;

    try {
      const { data: chatWith, error: userError } = await supabase
        .from("users")
        .select("id, username, nick, avatar_url, last_online, deletion_requested_at")
        .eq("nick", chatWithNick)
        .single();

      if (userError || !chatWith) {
        return res.status(404).json({ success: false, error: "Пользователь не найден" });
      }

      let chatId = null;
      let chatMember = { note: null, pinned: false, is_blocked: false };

      // ========== ЧАТ С САМИМ СОБОЙ ==========
      if (chatWith.id === id) {
        // Ищем приватный чат, в котором только один участник (ты)
        const { data: myPrivateChats } = await supabase
          .from("chat_members")
          .select("chat_id, chats!inner(is_group)")
          .eq("user_id", id)
          .eq("chats.is_group", false);

        if (myPrivateChats && myPrivateChats.length > 0) {
          for (const item of myPrivateChats) {
            const { count } = await supabase
              .from("chat_members")
              .select("*", { count: "exact", head: true })
              .eq("chat_id", item.chat_id);

            if (count === 1) {
              chatId = item.chat_id;
              break;
            }
          }
        }

        // Если self-чат не найден — создаём
        if (!chatId) {
          const { data: newChat, error: createError } = await supabase
            .from("chats")
            .insert({ is_group: false })
            .select("id")
            .single();

          if (createError) throw createError;

          chatId = newChat.id;

          await supabase.from("chat_members").insert({
            chat_id: chatId,
            user_id: id,
          });
        }
      }
      // ========== ОБЫЧНЫЙ ПРИВАТНЫЙ ЧАТ ==========
      else {
        const { data: myChats } = await supabase
          .from("chat_members")
          .select("chat_id, chats!inner(is_group)")
          .eq("user_id", id)
          .eq("chats.is_group", false);

        const myChatIds = (myChats || []).map((c) => c.chat_id);

        const { data: theirChats } = await supabase
          .from("chat_members")
          .select("chat_id, chats!inner(is_group)")
          .eq("user_id", chatWith.id)
          .eq("chats.is_group", false);

        const theirChatIds = (theirChats || []).map((c) => c.chat_id);

        chatId = myChatIds.find((cid) => theirChatIds.includes(cid)) || null;
      }

      let messages = [];
      let hasMore = false;

      if (chatId) {
        const { data: cm } = await supabase
          .from("chat_members")
          .select("note, pinned, is_blocked")
          .eq("chat_id", chatId)
          .eq("user_id", id)
          .single();

        // Users retain access to their personal chat history while blocked,
        // so they can review it and remove the block.
        if (!cm) {
          return res.status(403).json({ success: false, error: "Нет доступа к чату" });
        }
        chatMember = cm;

        // am_i_blocked имеет смысл только если это не self-чат
        if (chatWith.id !== id) {
          const { data: am_i_blocked_data } = await supabase
            .from("chat_members")
            .select("is_blocked")
            .eq("chat_id", chatId)
            .eq("user_id", chatWith.id)
            .single();

          chatWith.am_i_blocked = am_i_blocked_data?.is_blocked || false;
        } else {
          chatWith.am_i_blocked = false;
        }

        const result = await getChatMessages(supabase, chatId, id, {
          limit,
          beforeId,
          aroundId,
        });

        messages = result.messages;
        hasMore = result.hasMore;

        // Помечаем как прочитанные (только при первой загрузке)
        if (!beforeId) {
          const messagesToUpdate = messages.filter(
            (m) => m.sender_id !== id && !m.read_by.includes(id)
          );

          if (messagesToUpdate.length > 0) {
            for (const m of messagesToUpdate) {
              await supabase
                .from("messages")
                .update({ read_by: [...m.read_by, id] })
                .eq("id", m.id);

              broadcastMessageRead(chatId, m.id, id);
            }
          }
        }
      }

      // A greeting is a preview of the recipient's settings, not a stored message.
      // Check the entire conversation history, including hidden messages.
      let welcomeMessage = null;
      if (chatWith.id !== id && !chatMember.is_blocked && !chatWith.am_i_blocked) {
        let hasHistory = false;

        if (chatId) {
          const { count, error: historyError } = await supabase
            .from("messages")
            .select("id", { count: "exact", head: true })
            .eq("chat_id", chatId);

          if (historyError) throw historyError;
          hasHistory = (count || 0) > 0;
        }

        if (!hasHistory) {
          const { data: ownerSettings, error: welcomeError } = await supabase
            .from("settings")
            .select("chat_welcome")
            .eq("user_id", chatWith.id)
            .maybeSingle();

          if (welcomeError) throw welcomeError;
          const greeting = ownerSettings?.chat_welcome;
          if (greeting?.enabled === true && typeof greeting.text === "string" && greeting.text.trim()) {
            welcomeMessage = greeting.text.trim();
          }
        }
      }

      res.json({
        success: true,
        welcome_message: welcomeMessage,
        user: {
          id: chatWith.id,
          nick: chatWith.nick,
          username: chatWith.username,
          avatar_url: chatWith.avatar_url,
          last_online: chatWith.last_online,
          deletion_pending: Boolean(chatWith.deletion_requested_at),
          note: chatMember.note,
          is_blocked: chatMember.is_blocked,
          pinned: chatMember.pinned,
          am_i_blocked: chatWith.am_i_blocked ?? false,
        },
        chat_id: chatId,
        messages,
        hasMore,
      });
    } catch (err) {
      console.error("Ошибка запроса к Supabase:", err);
      res.status(500).json({ success: false, error: "Ошибка сервера" });
    }
  });

  // ====================== GET /chat/group/:id ======================
  app.get("/chat/group/:id", authenticateUser(supabase), async (req, res) => {
    if (!req.user?.id) return res.status(401).json({ success: false, error: "Не авторизован" });
    const { id: userId } = req.user;
    const chatId = req.params.id;
    const limit = req.query.limit;
    const beforeId = req.query.beforeId;
    const aroundId = req.query.aroundId;

    try {
      const { data: member, error: memberError } = await supabase
        .from("chat_members")
        .select("id, note, pinned, is_blocked")
        .eq("chat_id", chatId)
        .eq("user_id", userId)
        .single();

      if (memberError || !member || member.is_blocked) {
        return res.status(403).json({ success: false, error: "Нет доступа к чату" });
      }

      const { data: chat, error: chatError } = await supabase
        .from("chats")
        .select("id, name, avatar_url")
        .eq("id", chatId)
        .single();

      if (chatError || !chat) {
        return res.status(404).json({ success: false, error: "Чат не найден" });
      }

      const { data: memberIds } = await supabase
        .from("chat_members")
        .select("user_id")
        .eq("chat_id", chatId);

      const userIds = (memberIds || []).map((m) => m.user_id);

      const { data: members } = await supabase
        .from("users")
        .select("id, nick, username, avatar_url")
        .in("id", userIds);

      const result = await getChatMessages(supabase, chatId, userId, {
        limit,
        beforeId,
        aroundId,
      });

      const messages = result.messages;
      const hasMore = result.hasMore;

      if (!beforeId) {
        const messagesToUpdate = messages.filter(
          (m) => m.sender_id !== userId && !m.read_by.includes(userId)
        );

        if (messagesToUpdate.length > 0) {
          for (const m of messagesToUpdate) {
            await supabase
              .from("messages")
              .update({ read_by: [...m.read_by, userId] })
              .eq("id", m.id);

            broadcastMessageRead(chatId, m.id, userId);
          }
        }
      }

      res.json({
        success: true,
        chat: {
          id: chat.id,
          name: chat.name,
          avatar_url: chat.avatar_url,
          is_group: true,
          can_send_messages: await hasServerPermission(supabase, chatId, userId, PERMS.send_messages),
          members: (members || []).map((m) => ({
            id: m.id,
            nick: m.nick,
            avatar_url: m.avatar_url,
            name: m.username,
          })),
          note: member.note ?? false,
          is_blocked: member.is_blocked ?? false,
          pinned: member.pinned ?? false,
          am_i_blocked: false,
          last_online: "",
        },
        messages,
        hasMore,
      });
    } catch (err) {
      console.error("Ошибка в /chat/group/:id:", err);
      res.status(500).json({ success: false, error: "Ошибка сервера" });
    }
  });

  // ====================== POST /chat (отправка сообщения) ======================
  app.post("/chat", authenticateUser(supabase), parseAttachments, async (req, res) => {
    if (!req.user?.id) return res.status(401).json({ success: false, error: "Не авторизован" });
    const { id: senderId } = req.user;
    const { receiver_nick, chat_id: reqChatId, text, answer_id } = req.body;

    let redirect = [];
    let show_names = true;

    if (req.body.redirect) {
      try {
        redirect = typeof req.body.redirect === "string" ? JSON.parse(req.body.redirect) : req.body.redirect;
      } catch {
        return res.status(400).json({ success: false, error: "Некорректная пересылка" });
      }
      if (!Array.isArray(redirect) || redirect.length > 20 ||
          redirect.some(id => !Number.isSafeInteger(Number(id)) || Number(id) <= 0)) {
        return res.status(400).json({ success: false, error: "Некорректная пересылка" });
      }
      show_names = req.body.showNames === "1";
    }

    const files = req.files || [];
    let voice;
    try { voice = voiceMetadata(req.body.voice_metadata, files); }
    catch { return res.status(400).json({success: false, error: "Invalid voice metadata"}); }

    if ((!text || !text.trim()) && files.length === 0 && redirect.length === 0 && !req.body.entity_type) {
      return res.status(400).json({ success: false, error: "Сообщение пустое" });
    }

    try {
      let chatId;

      // ========== Групповой чат ==========
      if (reqChatId) {
        chatId = reqChatId;

        const { data: member } = await supabase
          .from("chat_members")
          .select("id, is_blocked")
          .eq("chat_id", chatId)
          .eq("user_id", senderId)
          .single();

        if (!member || member.is_blocked) {
          return res.status(403).json({ success: false, error: "Нет доступа к группе" });
        }
      }
      // ========== Приватный чат (включая self) ==========
      else if (receiver_nick) {
        const { data: receiverUser, error: receiverError } = await supabase
          .from("users")
          .select("id,deletion_requested_at")
          .eq("nick", receiver_nick)
          .single();

        if (receiverError || !receiverUser) {
          return res.status(404).json({ success: false, error: "Пользователь не найден" });
        }

        if (receiverUser.deletion_requested_at) {
          return res.status(403).json({ success: false, error: "Получатель ожидает удаления аккаунта" });
        }

        const receiver_id = receiverUser.id;

        // ========== ЧАТ С САМИМ СОБОЙ ==========
        if (receiver_id === senderId) {
          const { data: myPrivateChats } = await supabase
            .from("chat_members")
            .select("chat_id, chats!inner(is_group)")
            .eq("user_id", senderId)
            .eq("chats.is_group", false);

          if (myPrivateChats && myPrivateChats.length > 0) {
            for (const item of myPrivateChats) {
              const { count } = await supabase
                .from("chat_members")
                .select("*", { count: "exact", head: true })
                .eq("chat_id", item.chat_id);

              if (count === 1) {
                chatId = item.chat_id;
                break;
              }
            }
          }

          // Создаём self-чат, если не нашли
          if (!chatId) {
            const { data: newChat } = await supabase
              .from("chats")
              .insert({ is_group: false })
              .select("id")
              .single();

            chatId = newChat.id;

            await supabase.from("chat_members").insert({
              chat_id: chatId,
              user_id: senderId,
            });
          }
        }
        // ========== ОБЫЧНЫЙ ПРИВАТНЫЙ ЧАТ ==========
        else {
          const { data: myChats } = await supabase
            .from("chat_members")
            .select("chat_id, chats!inner(is_group)")
            .eq("user_id", senderId)
            .eq("chats.is_group", false);

          const myChatIds = myChats?.map((c) => c.chat_id) || [];

          const { data: theirChats } = await supabase
            .from("chat_members")
            .select("chat_id, chats!inner(is_group)")
            .eq("user_id", receiver_id)
            .eq("chats.is_group", false);

          const theirChatIds = theirChats?.map((c) => c.chat_id) || [];

          chatId = myChatIds.find((cid) => theirChatIds.includes(cid));

          if (!chatId) {
            const { data: newChat } = await supabase
              .from("chats")
              .insert({ is_group: false })
              .select("id")
              .single();

            chatId = newChat.id;

            await supabase.from("chat_members").insert([
              { chat_id: chatId, user_id: senderId },
              { chat_id: chatId, user_id: receiver_id },
            ]);
          }
        }

      } else {
        return res.status(400).json({ success: false, error: "Не указан получатель или группа" });
      }

      // Personal chat blocks are not a history access restriction. They do
      // prevent new messages from either side until the block is removed.
      const { data: destinationChat, error: destinationError } = await supabase.from("chats")
        .select("is_group").eq("id", chatId).maybeSingle();
      if (destinationError || !destinationChat) throw destinationError || new Error("Chat not found");
      if (destinationChat.is_group && !(await hasServerPermission(supabase, chatId, senderId, PERMS.send_messages))) {
        return res.status(403).json({ success: false, error: "У вас нет прав писать в данную беседу" });
      }
      if (!destinationChat.is_group) {
        const { data: participants, error: participantsError } = await supabase.from("chat_members")
          .select("user_id, is_blocked").eq("chat_id", chatId);
        if (participantsError) throw participantsError;
        if (!participants?.some(participant => participant.user_id === senderId) ||
            participants.some(participant => participant.is_blocked)) {
          return res.status(403).json({ success: false, error: "Чат заблокирован" });
        }
        const recipients = participants.map(participant => participant.user_id).filter(id => id !== senderId);
        if (recipients.length) {
          const { data: pendingUsers, error: pendingError } = await supabase.from("users")
            .select("id").in("id", recipients).not("deletion_requested_at", "is", null);
          if (pendingError) throw pendingError;
          if (pendingUsers?.length) return res.status(403).json({ success: false, error: "Получатель ожидает удаления аккаунта" });
        }
      }

      // An integer message id is not proof of access. Verify each source message,
      // including an already-forwarded wrapper, before resolving its original.
      const resolvedRedirects = [];
      if (redirect.length > 0) {
        const { data: targetChat, error: chatError } = await supabase.from("chats")
          .select("is_group").eq("id", chatId).maybeSingle();
        if (chatError || !targetChat) throw chatError || new Error("Chat not found");
        if (targetChat.is_group && !(await hasServerPermission(supabase, chatId, senderId, PERMS.redirect_messages))) {
          return res.status(403).json({ success: false, error: "Нет прав на пересылку" });
        }
        for (const rid of redirect) {
          const { data: source, error: sourceError } = await supabase.from("messages")
            .select("id, chat_id, hidden").eq("id", Number(rid)).maybeSingle();
          if (sourceError) throw sourceError;
          if (!source || !(await canAccessMessage(supabase, source, senderId))) {
            return res.status(403).json({ success: false, error: "Нет доступа к пересылаемому сообщению" });
          }
          const { data: sourceChat, error: sourceChatError } = await supabase.from("chats")
            .select("is_group").eq("id", source.chat_id).maybeSingle();
          if (sourceChatError) throw sourceChatError;
          if (sourceChat?.is_group && !(await hasServerPermission(supabase, source.chat_id, senderId, PERMS.redirect_messages))) {
            return res.status(403).json({ success: false, error: "Нет прав на пересылку" });
          }
          resolvedRedirects.push(await resolveOriginalRedirect(supabase, source.id));
        }
      }

      if (answer_id !== undefined && answer_id !== null && answer_id !== "") {
        if (!Number.isSafeInteger(Number(answer_id)) || Number(answer_id) <= 0) {
          return res.status(400).json({ success: false, error: "Некорректный ответ" });
        }
        const { data: quoted, error: quotedError } = await supabase.from("messages")
          .select("id, chat_id, hidden").eq("id", Number(answer_id)).eq("chat_id", chatId).maybeSingle();
        if (quotedError) throw quotedError;
        if (!quoted || !(await canAccessMessage(supabase, quoted, senderId))) {
          return res.status(403).json({ success: false, error: "Нет доступа к сообщению для ответа" });
        }
      }

      let sharedEntity = null;
      if (req.body.entity_type || req.body.entity_id) {
        sharedEntity = await sharedEntityPreview(supabase, req.body.entity_type, req.body.entity_id, senderId);
        if (!sharedEntity) return res.status(404).json({ success: false, error: "Object not available" });
      }
      // Основное сообщение
      const { data: mainMessage } = await supabase
        .from("messages")
        .insert([
          {
            chat_id: chatId,
            sender_id: senderId,
            content: text || "",
            entity_type: sharedEntity?.kind || null,
            entity_id: sharedEntity?.id || null,
            answer_id: answer_id || null,
            redirected_id: resolvedRedirects.length > 0 ? resolvedRedirects[0] : null,
            show_names: redirect.length ? show_names : true,
          },
        ])
        .select()
        .single();

      const createdMessages = [mainMessage];

      // Дополнительные redirect-сообщения
      if (resolvedRedirects.length > 1) {
        for (let i = 1; i < resolvedRedirects.length; i++) {
          const { data: redirectMsg } = await supabase
            .from("messages")
            .insert([
              {
                chat_id: chatId,
                sender_id: senderId,
                content: "",
                redirected_id: resolvedRedirects[i],
                show_names: show_names,
              },
            ])
            .select()
            .single();

          createdMessages.push(redirectMsg);
        }
      }

      // Загрузка файлов
      let filesData = [];
      if (files.length > 0) {
        for (const [index, file] of files.entries()) {
          const ext = path.extname(file.originalname);
          const uniqueName = crypto.randomUUID() + ext;
          const filePath = `${senderId}/${uniqueName}`;

          const { error: uploadError } = await supabase.storage
            .from("media")
            .upload(filePath, file.buffer, { contentType: file.mimetype });

          if (uploadError) throw uploadError;

          const {
            data: { publicUrl },
          } = supabase.storage.from("media").getPublicUrl(filePath);

          filesData.push({
            message_id: mainMessage.id,
            file_url: publicUrl,
            file_name: file.originalname,
            file_type: file.mimetype.substring(0, 50),
            file_size: file.size,
            ...voice.get(index),
          });
        }

        const { error: insertError } = await supabase.from("message_files").insert(filesData);
        if (insertError) throw insertError;
      }

      // Инфо отправителя
      const { data: senderInfo } = await supabase
        .from("users")
        .select("username, nick, avatar_url")
        .eq("id", senderId)
        .single();

      // Формируем ответ и бродкаст
      const finalResponseMessages = [];

      for (const msg of createdMessages) {
        const currentMsgFiles =
          msg.id === mainMessage.id
            ? filesData.map((f) => ({
                url: f.file_url,
                name: f.file_name,
                type: f.file_type,
                ...voiceFields(f),
              }))
            : [];

        let redirectedFullInfo = {};

        if (msg.redirected_id) {
          const { data: originalMsg } = await supabase
            .from("messages")
            .select(
              "content, sender_id, answer_id, message_files (file_url, file_name, file_type, kind, duration_ms, waveform)"
            )
            .eq("id", msg.redirected_id)
            .single();

          if (originalMsg) {
            let originalUser = null;

            if (msg.show_names) {
              const { data: ou } = await supabase
                .from("users")
                .select("username, nick")
                .eq("id", originalMsg.sender_id)
                .single();

              originalUser = ou;
            }

            redirectedFullInfo = {
              redirected_name: originalUser
                ? originalUser.username || originalUser.nick
                : null,
              redirected_nick: originalUser ? originalUser.nick : null,
              redirected_content: originalMsg.content,
              redirected_answer: originalMsg.answer_id,
              redirected_files:
                originalMsg.message_files?.map((f) => ({
                  url: f.file_url,
                  name: f.file_name,
                  type: f.file_type,
                ...voiceFields(f),
                })) || [],
            };
          }
        }

        const completeMessage = {
          ...msg,
          sender_name: senderInfo ? senderInfo.username || senderInfo.nick : null,
          sender_nick: senderInfo ? senderInfo.nick : null,
          sender_avatar_url: senderInfo?.avatar_url,
          read_by: msg.read_by || [],
          reactions: [],
          files: currentMsgFiles,
          ...redirectedFullInfo,
          is_system: false,
        };

        broadcastNewMessage(chatId, completeMessage);
        finalResponseMessages.push(completeMessage);
      }

      // Do not trigger the bot before all blocking and authorization checks.
      if (receiver_nick === "ATBot") {
        const bot = BotInit(supabase);
        void bot.handleMessage({ chatId, userMessage: text });
      }

      res.json({ success: true, messages: finalResponseMessages });
    } catch (err) {
      console.error("Ошибка при отправке сообщения:", err);
      res.status(500).json({ success: false, error: "Ошибка сервера" });
    }
  });

  // ====================== PATCH /messages/:id ======================
  app.patch("/messages/:id", authenticateUser(supabase), parseAttachments, async (req, res) => {
    if (!req.user?.id) return res.status(401).json({ success: false, error: "Не авторизован" });
    const { id: userId } = req.user;
    const messageId = parseInt(req.params.id);
    const { text, answer_id, kept_urls } = req.body;
    const newFiles = req.files || [];
    let keptUrls;
    try {
      keptUrls = kept_urls ? JSON.parse(kept_urls) : [];
    } catch {
      return res.status(400).json({ success: false, error: "Некорректный список файлов" });
    }
    if (!Number.isSafeInteger(messageId) || messageId <= 0 ||
        (text !== undefined && typeof text !== "string") ||
        !Array.isArray(keptUrls) || keptUrls.length > 20 ||
        keptUrls.some(url => typeof url !== "string" || url.length > 2048)) {
      return res.status(400).json({ success: false, error: "Некорректные параметры" });
    }

    if ((!text || !text.trim()) && newFiles.length === 0 && keptUrls.length === 0) {
      return res.status(400).json({ success: false, error: "Сообщение пустое" });
    }

    try {
      const { data: message, error: msgError } = await supabase
        .from("messages")
        .select("*, chat_id")
        .eq("id", messageId)
        .single();

      if (msgError || !message) {
        return res.status(404).json({ success: false, error: "Сообщение не найдено" });
      }

      if (message.sender_id !== userId || !(await canAccessMessage(supabase, message, userId))) {
        return res.status(403).json({ success: false, error: "Вы не автор сообщения" });
      }

      const { data: voiceFile, error: voiceError } = await supabase.from("message_files")
        .select("id").eq("message_id", messageId).eq("kind", "voice").limit(1);
      if (voiceError) throw voiceError;
      if (voiceFile?.length) return res.status(400).json({success: false, error: "Voice recordings cannot be edited"});
      const updates = { edited: true };
      if (text !== undefined) updates.content = text;
      if (answer_id !== undefined && answer_id !== "") {
        const replyId = Number(answer_id);
        if (!Number.isSafeInteger(replyId) || replyId <= 0) {
          return res.status(400).json({ success: false, error: "Некорректное сообщение для ответа" });
        }
        const { data: reply, error: replyError } = await supabase.from("messages")
          .select("id, chat_id, hidden")
          .eq("id", replyId).eq("chat_id", message.chat_id).maybeSingle();
        if (replyError || !reply || !(await canAccessMessage(supabase, reply, userId))) {
          return res.status(403).json({ success: false, error: "Нет доступа к сообщению для ответа" });
        }
        updates.answer_id = replyId;
      }

      const { error: updateError } = await supabase.from("messages")
        .update(updates).eq("id", messageId);
      if (updateError) throw updateError;

      // Delete attachments by database IDs, never by an untrusted PostgREST filter.
      const { data: existingFiles, error: existingError } = await supabase
        .from("message_files").select("id, file_url, kind").eq("message_id", messageId);
      if (existingError) throw existingError;
      const kept = new Set(keptUrls.map(url => originalAssetUrl(url, supabase)));
      const deleteIds = (existingFiles || []).filter(file => !kept.has(file.file_url))
        .map(file => file.id);
      if (deleteIds.length) {
        const { error: deletionError } = await supabase.from("message_files")
          .delete().eq("message_id", messageId).in("id", deleteIds);
        if (deletionError) throw deletionError;
      }

      let newFilesData = [];
      if (newFiles.length > 0) {
        for (const file of newFiles) {
          const ext = path.extname(file.originalname);
          const uniqueName = crypto.randomUUID() + ext;
          const filePath = `${userId}/${uniqueName}`;

          const { error: uploadError } = await supabase.storage
            .from("media")
            .upload(filePath, file.buffer, { contentType: file.mimetype });

          if (uploadError) throw uploadError;

          const {
            data: { publicUrl },
          } = supabase.storage.from("media").getPublicUrl(filePath);

          newFilesData.push({
            message_id: messageId,
            file_url: publicUrl,
            file_name: file.originalname,
            file_type: file.mimetype.substring(0, 50),
            file_size: file.size,
          });
        }

        const { error: insertError } = await supabase.from("message_files").insert(newFilesData);
        if (insertError) throw insertError;
      }

      const { data: updatedFiles } = await supabase
        .from("message_files")
        .select("file_url, file_name, file_type, kind, duration_ms, waveform")
        .eq("message_id", messageId);

      const messageWithFiles = {
        ...message,
        content: text || message.content,
        files: updatedFiles.map((f) => ({
          url: f.file_url,
          name: f.file_name,
          type: f.file_type,
                ...voiceFields(f),
        })),
        edited: true,
      };

      broadcastMessageEdited(message.chat_id, messageWithFiles);

      res.json({ success: true, message: messageWithFiles });
    } catch (err) {
      console.error("Ошибка при редактировании сообщения:", err);
      res.status(500).json({ success: false, error: "Ошибка сервера" });
    }
  });

  app.post("/chat/voice-listened", authenticateUser(supabase), async (req, res) => {
    const actor = req.user?.id;
    const messageId = Number(req.body.messageId);
    if (!actor) return res.sendStatus(401);
    if (!Number.isSafeInteger(messageId) || messageId <= 0) return res.sendStatus(400);
    try {
      const {data: message, error} = await supabase.from("messages").select("id,chat_id,hidden,redirected_id,sender_id").eq("id", messageId).maybeSingle();
      if (error) throw error;
      if (!message || !(await canAccessMessage(supabase, message, actor))) return res.sendStatus(403);
      const ids = [message.id];
      if (message.redirected_id) ids.push(await resolveOriginalRedirect(supabase, message.redirected_id));
      const {data: files, error: fileError} = await supabase.from("message_files").select("id").in("message_id", ids).eq("kind", "voice").limit(1);
      if (fileError) throw fileError;
      if (!files?.length) return res.sendStatus(400);
      const {error: saveError} = await supabase.from("voice_listened").upsert({message_id: messageId,user_id: actor}, {onConflict:"message_id,user_id",ignoreDuplicates:true});
      if (saveError) throw saveError;
      await broadcastVoiceListened(message.chat_id, messageId, actor, message.sender_id);
      return res.json({success:true});
    } catch (error) { console.error("Voice listened", error); return res.sendStatus(500); }
  });

  // ====================== POST /chat/read ======================
  app.post("/chat/read", authenticateUser(supabase), async (req, res) => {
    if (!req.user?.id) return res.status(401).json({ success: false, error: "Не авторизован" });
    const { id } = req.user;
    const { messageId } = req.body;

    if (!messageId) {
      return res.status(400).json({ success: false, error: "messageId обязателен" });
    }

    try {
      const { data: msg, error: msgError } = await supabase
        .from("messages")
        .select("id, read_by, chat_id, hidden")
        .eq("id", messageId)
        .single();

      if (msgError || !msg) {
        return res.status(404).json({ success: false, error: "Сообщение не найдено" });
      }

      if (!(await canAccessMessage(supabase, msg, id))) {
        return res.status(403).json({ success: false, error: "Нет доступа к сообщению" });
      }
      if (!(msg.read_by || []).includes(id)) {
        await supabase
          .from("messages")
          .update({
            read_by: [...(msg.read_by || []), id],
          })
          .eq("id", messageId);

        broadcastMessageRead(msg.chat_id, messageId, id);
      }

      res.json({ success: true });
    } catch (err) {
      console.error("Ошибка при обновлении read_by:", err);
      res.status(500).json({ success: false, error: "Ошибка сервера" });
    }
  });
}
