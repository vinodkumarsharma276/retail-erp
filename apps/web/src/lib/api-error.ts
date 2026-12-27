/** What the server said went wrong: the first field problem if there is one, else its message. */
export function apiErrorText(error: unknown, fallback: string): string {
  const e = error as {
    response?: { data?: { error?: string; details?: Array<{ message?: string }> } };
    message?: string;
  };
  return e?.response?.data?.details?.[0]?.message ?? e?.response?.data?.error ?? e?.message ?? fallback;
}
