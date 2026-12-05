/** C-14: backend diagnostics can mention CLI-only flags; do not echo them into user prompts. */
export function confirmationCopy(text: string): string {
  return text.replace(/--confirm[\w-]*(?:=[^\s"'\x60]+)?/gi, '[命令行确认参数已隐藏]');
}
