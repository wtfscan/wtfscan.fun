export function authorized(secret: string, supplied: string | null) {
  if (!/^[a-f0-9]{64}$/.test(secret) || supplied?.length !== secret.length) return false;
  let difference = 0;
  for (let i = 0; i < secret.length; i++) difference |= secret.charCodeAt(i) ^ supplied.charCodeAt(i);
  return difference === 0;
}
