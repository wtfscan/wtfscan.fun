const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

export function mintAddress(value: unknown): value is string {
  if (typeof value !== 'string' || value.length < 32 || value.length > 44) return false;
  let bytes = 0;
  let integer = 0n;
  for (const character of value) {
    const digit = alphabet.indexOf(character);
    if (digit < 0) return false;
    integer = integer * 58n + BigInt(digit);
  }
  while (integer > 0n) {
    bytes++;
    integer >>= 8n;
  }
  return bytes + (value.match(/^1+/)?.[0].length ?? 0) === 32;
}

const p = 2n ** 255n - 19n;
const d = 37095705934669439343138083508754565189542113879843219016388785533085940283555n;
function mod(n: bigint) {
  return (n % p + p) % p;
}

// A compressed Edwards point exists when (y²−1)/(d*y²+1) has a square root.
// Multiplying by the denominator preserves quadratic residuosity.
export function isEdwardsPoint(bytes: Uint8Array, wallet = false) {
  const y = bytes.reduceRight((value, byte, i) => 256n * value + BigInt(i === 31 ? byte & 127 : byte), 0n);
  const ySquared = mod(y * y);
  let base = mod((ySquared - 1n) * (d * ySquared + 1n));
  if (y >= p || (wallet && y === 0n)) return false;
  if (base === 0n) return !wallet;
  let result = 1n;
  for (let power = (p - 1n) / 2n; power > 0n; power >>= 1n) {
    if (power & 1n) result = result * base % p;
    base = base * base % p;
  }
  return result === 1n;
}

export function isSigningAddress(value: string) {
  if (!mintAddress(value)) return false;
  let integer = 0n;
  for (const character of value) integer = integer * 58n + BigInt(alphabet.indexOf(character));
  const bytes = new Uint8Array(32);
  for (let index = 31; index >= 0; index--, integer >>= 8n) bytes[index] = Number(integer & 255n);
  return isEdwardsPoint(bytes, true);
}
