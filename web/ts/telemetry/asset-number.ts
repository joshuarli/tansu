/** The 32-bit FNV-1a hash of a built file's name. */
export function assetNumber(file: string): number {
  let hash = 0x81_1c_9d_c5;
  for (let index = 0; index < file.length; index += 1) {
    hash = Math.imul(hash ^ file.charCodeAt(index), 0x01_00_01_93) >>> 0;
  }
  return hash;
}
