import test from "node:test";
import assert from "node:assert/strict";
import { voiceMetadata, voiceFields } from "../utils/voiceMetadata.js";
const file = {mimetype:"audio/mp4",buffer:Buffer.from("00000018667479706d703432","hex"),size:12};
const meta = {index:0,kind:"voice",duration_ms:1000,waveform:[0,.5,1]};
test("explicit voice metadata is bounded and container checked", () => {
 assert.deepEqual(voiceMetadata(JSON.stringify([meta]),[file]).get(0),{kind:"voice",duration_ms:1000,waveform:[0,.5,1]});
 assert.equal(voiceMetadata(undefined,[file]).size,0);
 for (const invalid of [{...meta,index:1},{...meta,duration_ms:600001},{...meta,waveform:[2]}])
  assert.throws(()=>voiceMetadata([invalid],[file]));
 assert.throws(()=>voiceMetadata([meta],[{...file,buffer:Buffer.alloc(12)}]));
 assert.deepEqual(voiceFields({kind:"file"}),{});
});
