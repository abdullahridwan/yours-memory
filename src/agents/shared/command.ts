// Quoting for the shells the tools run hooks in.
const single = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`
export const double = (s: string) => `"${s}"`

export const posix = (node: string, hook: string) => [single(node), single(hook)]

/** Plain cmd /c drops the first and last quote of a line that starts with one, so never start with a quote. */
export function cmd(node: string, hook: string): string[] {
  return [node, hook].every(p => /^[\w\\/:.~-]+$/.test(p)) ? [node, hook] : ['call', double(node), double(hook)]
}
