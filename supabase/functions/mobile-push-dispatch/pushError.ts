export function isTerminalFcmFailure(status: string, message: string): boolean {
  if (status === "UNREGISTERED" || status === "SENDER_ID_MISMATCH") return true;
  // FCM may return NOT_FOUND with the legacy detail "NotRegistered"
  // when a token belongs to an uninstalled/replaced Android app.
  return status === "NOT_FOUND"
    && /notregistered|requested entity was not found/i.test(message);
}
