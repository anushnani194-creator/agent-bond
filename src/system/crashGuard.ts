/**
 * One bad WhatsApp message must never take the whole agent down.
 * Seen in the wild: a message that can't be decrypted → the library's resend request is refused →
 * an unhandled rejection → Node exits → WhatsApp redelivers the same message → crash loop.
 */
let report: (text: string) => void = (text) => console.error(text);

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** Errors from inside the WhatsApp/encryption libraries are survivable; our own may not be. */
export function isLibraryError(err: unknown): boolean {
  return (
    !!err &&
    typeof err === 'object' &&
    ((err as { isBoom?: boolean }).isBoom === true || /baileys|libsignal|WABinary|noise-handler/i.test(String((err as Error).stack ?? '')))
  );
}

export function installCrashGuards(): void {
  process.on('unhandledRejection', (err) => {
    report(`Recovered from a background error (the agent keeps running): ${errorText(err)}`);
  });
  process.on('uncaughtException', (err) => {
    if (isLibraryError(err)) {
      report(`Recovered from a WhatsApp library error (the agent keeps running): ${errorText(err)}`);
      return;
    }
    console.error('Fatal error:', err);
    process.exit(1);
  });
}

/** Where recovered errors are reported (the activity log, once the app is up). */
export function setCrashReporter(fn: (text: string) => void): void {
  report = fn;
}
