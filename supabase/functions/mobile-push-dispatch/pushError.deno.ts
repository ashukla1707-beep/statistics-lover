import { isTerminalFcmFailure } from "./pushError.ts";

function assertEquals(actual: unknown, expected: unknown, label: string): void {
  if (actual !== expected) {
    throw new Error(`${label}: expected ${String(expected)}, received ${String(actual)}`);
  }
}

Deno.test("treats FCM UNREGISTERED as terminal", () => {
  assertEquals(isTerminalFcmFailure("UNREGISTERED", "Token is no longer valid"), true, "UNREGISTERED");
});

Deno.test("treats FCM NOT_FOUND NotRegistered as terminal", () => {
  assertEquals(isTerminalFcmFailure("NOT_FOUND", "NotRegistered"), true, "NotRegistered");
});

Deno.test("treats FCM NOT_FOUND requested-entity response as terminal", () => {
  assertEquals(isTerminalFcmFailure("NOT_FOUND", "Requested entity was not found."), true, "requested entity");
});

Deno.test("treats sender ID mismatch as terminal", () => {
  assertEquals(isTerminalFcmFailure("SENDER_ID_MISMATCH", "Sender ID mismatch"), true, "sender mismatch");
});

Deno.test("does not treat transient or unrelated errors as terminal", () => {
  assertEquals(isTerminalFcmFailure("UNAVAILABLE", "Temporary server failure"), false, "UNAVAILABLE");
  assertEquals(isTerminalFcmFailure("INTERNAL", "Internal error"), false, "INTERNAL");
  assertEquals(isTerminalFcmFailure("NOT_FOUND", "Unrelated missing resource"), false, "unrelated NOT_FOUND");
});
