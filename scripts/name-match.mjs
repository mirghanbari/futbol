// Shared team-name normalization for joining football-data.org records
// (canonical, full legal names) against other providers (ESPN, FotMob — both
// use short common names). Not a general fuzzy matcher: normalization alone
// closes some of the gap, but real naming differences ("Real Racing Club de
// Santander" vs "Racing Santander") need an explicit alias table per
// provider — see ALIASES in espn-shared.mjs.
const STRIP_WORDS = new Set([
  "fc", "afc", "cf", "cd", "sc", "ac", "as", "ss", "ssc", "ud", "rc", "sv",
  "vfl", "vfb", "tsg", "sd", "calcio", "club", "de", "futbol",
]);

export function normalizeTeamName(name) {
  return name
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "") // fold diacritics: münchen -> munchen
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((word) => word && !STRIP_WORDS.has(word))
    .join(" ")
    .trim();
}

// Letters that are their own character rather than a base plus an accent, so
// NFD leaves them whole and the a-z filter below would delete them —
// "Rønnow" came out as "r nnow" and matched nothing.
const LETTERS = { ø: "o", ł: "l", đ: "d", ð: "d", ı: "i", ß: "ss", æ: "ae", œ: "oe", þ: "th", ə: "a" };

// Our source gives some players a made-up birth date ("2025-06-30"), which must
// count as missing: it isn't evidence for a match or against one.
export function birthTime(person) {
  const time = Date.parse(person.dateOfBirth);
  return Date.now() - time > 14 * 365 * 86400000 ? time : NaN;
}

// For person names: no club-suffix stripping, just diacritic folding + case.
export function normalizePersonName(name) {
  return name
    .toLowerCase()
    .replace(/[øłđðıßæœþə]/g, (letter) => LETTERS[letter])
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter(Boolean)
    .join(" ")
    .trim();
}
