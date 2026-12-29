import assert from "node:assert/strict";
import test from "node:test";
import { attachmentPreviewUrl } from "../src/ui/AttachmentPanel.js";

test("attachment previews accept Buzz's relay proxy, native media and local blobs", () => {
  const page = "https://buzz.test/chat";
  const media = `https://relay.test/media/${"a".repeat(64)}.thumb.jpg`;
  const encoded = encodeURIComponent(media);
  for (const source of [
    `buzz-media://localhost/${encoded}`,
    `http://buzz-media.localhost/${encoded}`,
    `buzz-media://localhost/${encoded}?channel=team%2Fchat`,
    `http://buzz-media.localhost/${encoded.replace("thumb.jpg", "thumb.webp")}?cache=no-store`,
    `/api/relay/media?url=${encoded}`,
    `/api/relay/primary/media?url=${encoded}`,
    `https://buzz.test/api/relay/media?url=${encoded}`,
    "blob:https://buzz.test/fixture",
  ]) {
    assert.equal(attachmentPreviewUrl(source, page), new URL(source, page).href);
  }
});

test("attachment previews decline external or unsupported sources", () => {
  for (const source of [
    "https://other.test/file.json", "//other.test/api/relay/media", "http://localhost/file",
    "http://127.0.0.1/file", "/settings", "/api/relay/primary/upload",
    `buzz-media://localhost/${encodeURIComponent("https://relay.test/media/" + "a".repeat(64))}?cache=invalid`,
    "buzz-media://other/file", "http://buzz-media.localhost:3000/file",
    `buzz-media://localhost/${encodeURIComponent("https://relay.test/index.html")}`,
  ]) {
    assert.equal(attachmentPreviewUrl(source, "https://buzz.test/chat"), null, source);
  }
});
