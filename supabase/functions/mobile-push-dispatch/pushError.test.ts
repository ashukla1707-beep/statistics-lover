import { assertEquals } from "jsr:@std/assert";
import { isTerminalFcmFailure } from "./pushError.ts";

Deno.test("treats FCM UNREGISTERED as terminal", () => {
  assertEquals(isTerminalFcmFailure("UNREGISTERED", "Token is no longer valid"), true);
});

Deno.test("treats FCM NOT_FOUND NotRegistered as terminal", () => {
  assertEquals(isTerminalFcmFailure("NOT_FOUND", "NotRegistered"), true);
});

Deno.test("treats FCM NOT_FOUND requested-entity response as terminal", () => {
  assertEquals(isTerminalFcmFailure("NOT_FOUND", "Requested entity was not found."), true);
});

Deno.test("treats sender ID mismatch as terminal", () => {
  assertEquals(isTerminalFcmFailure("SENDER_ID_MISMATCH", "Sender ID mismatch"), true);
});

Deno.test("does not treat transient/internal errors as terminal", () => {
  assertEquals(isTerminalFcmFailure("UNAVAILABLE", "Temporary server failure"), false);
  assertEquals(isTerminalFcmFailure("INTERNAL", "Internal error"), false);
  assertEquals(isTerminalFcmFailure("NOT_FOUND", "Unrelated missing resource"), false);
});
