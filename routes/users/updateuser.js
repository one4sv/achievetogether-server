import { authenticateUser } from "../../middleware/token.js";

export default function(app, supabase) {
  app.post("/updateuser", authenticateUser(supabase), async (req, res) => {
    if (!req.user?.id) return res.status(401).json({ success: false, error: "Не авторизован" });
    const { id } = req.user;
    const payload = req.body; // expecting [{row: string, value: string}, ...]

    if (!Array.isArray(payload) || payload.length === 0) {
      return res.status(400).json({ success: false, error: "Empty payload" });
    }

    // whitelist of updatable columns
    const allowed = new Set(["username", "nick", "bio", "mail", "date_of_birth" /* avatar_url handled by /uploadavatar */ ]);

    const updateObj = {};
    for (const item of payload) {
      if (!item || typeof item.row !== "string") continue;
      const key = item.row;
      if (!allowed.has(key) || (req.user.oneaccManaged && key === "mail")) continue;
      updateObj[key] = item.value ?? null;
    }

    if (Object.keys(updateObj).length === 0) {
      return res.status(400).json({ success: false, error: "No valid fields to update" });
    }

    try {
      const { data, error } = await supabase
        .from("users")
        .update(updateObj)
        .eq("id", id)
        .select("id,nick,username,bio,mail,date_of_birth,avatar_url,last_online,registration_date,sex,oneacc_managed")
        .single();

      if (error) {
        console.error("Supabase update error:", error);
        return res.status(500).json({ success: false, error: "Ошибка при обновлении пользователя" });
      }

      return res.json({ success: true, user: data });
    } catch (err) {
      console.error("Server error updateuser:", err);
      return res.status(500).json({ success: false, error: "Ошибка сервера" });
    }
  });
}