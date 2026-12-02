// Match jev.find.split_lines so rendered rows share the server's result indices.
export function documentLines(text) {
  return text
    .split(/\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/)
    .map((line) => line.replace(/^[\p{White_Space}\x1f]+|([^\p{White_Space}\x1f])[\p{White_Space}\x1f]+$/gu, "$1"))
    .filter(Boolean);
}
