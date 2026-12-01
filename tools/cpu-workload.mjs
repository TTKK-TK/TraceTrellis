// An original arithmetic workload. Fixed iteration counts make the final checksum
// reproducible; native CPU sampling times and sample counts vary with the host.
function mixWords(words, round) {
  for (let i = 1; i < words.length; i++) {
    words[i] = Math.imul(words[i - 1] ^ words[i] ^ round, 0x45d9f3b) >>> 0;
  }
}

function foldWords(words) {
  let sum = 0;
  for (let i = words.length - 1; i >= 0; i--) sum = (Math.imul(sum, 33) + words[i]) >>> 0;
  return sum;
}

function runWorkload() {
  const words = Uint32Array.from({ length: 16384 }, (_, i) => Math.imul(i + 1, 0x9e3779b1));
  let checksum = 0;
  for (let round = 0; round < 1200; round++) {
    mixWords(words, round);
    checksum = (checksum ^ foldWords(words)) >>> 0;
  }
  return checksum;
}

console.log(runWorkload().toString(16).padStart(8, '0'));
