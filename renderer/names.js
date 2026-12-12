/**
 * A funny animal name for each take ("WobblyYak", "SoggyOtter"), put at the
 * front of its file name so takes are easy to tell apart and remember. Every
 * name is one word of 5 to 10 letters, and a name a take in the folder already
 * has isn't picked again while there are others left.
 *
 * Pure; covered by names.test.mjs.
 */

const ADJECTIVES = [
  "Bouncy", "Bubbly", "Burpy", "Cheeky", "Chunky", "Cranky", "Dizzy", "Dorky", "Fancy", "Fluffy",
  "Funky", "Fuzzy", "Giddy", "Goofy", "Grumpy", "Groovy", "Hasty", "Itchy", "Jazzy", "Jolly",
  "Kooky", "Lanky", "Loopy", "Lumpy", "Moody", "Nerdy", "Noisy", "Nutty", "Peppy", "Perky",
  "Puffy", "Quirky", "Rowdy", "Salty", "Sassy", "Silly", "Sleepy", "Snappy", "Sneaky", "Soggy",
  "Spunky", "Sweaty", "Tipsy", "Tubby", "Wacky", "Wiggly", "Witty", "Wobbly", "Wonky", "Zany",
  "Zippy", "Bald", "Shy", "Odd", "Smug", "Sly", "Mad", "Posh", "Sad", "Wee",
];

const ANIMALS = [
  "Yak", "Eel", "Emu", "Gnu", "Owl", "Ox", "Cat", "Dog", "Pig", "Bat",
  "Elk", "Ant", "Bee", "Cow", "Hen", "Ape", "Fox", "Koi", "Moth", "Goat",
  "Duck", "Toad", "Crab", "Frog", "Seal", "Wolf", "Mole", "Newt", "Slug", "Swan",
  "Lamb", "Hare", "Puma", "Lynx", "Mule", "Pony", "Wasp", "Clam", "Squid", "Llama",
  "Moose", "Goose", "Otter", "Sloth", "Panda", "Hippo", "Rhino", "Koala", "Lemur", "Gecko",
  "Bison", "Camel", "Tapir", "Walrus", "Badger", "Ferret", "Weasel", "Turkey", "Donkey", "Alpaca",
  "Wombat", "Gerbil", "Hamster", "Penguin", "Narwhal", "Pelican", "Lobster", "Raccoon", "Ostrich", "Chicken",
  "Gorilla", "Possum", "Puffin", "Muskox", "Dodo", "Kiwi", "Yeti", "Bunny", "Kitten", "Piglet",
];

/** Every name there is: adjective then animal, 5 to 10 letters. */
export const NAMES = ADJECTIVES.flatMap((a) => ANIMALS.map((b) => a + b)).filter((n) => n.length >= 5 && n.length <= 10);

/**
 * A name for a new take. `used` holds names already in the folder (any case);
 * those are skipped unless every name is taken. `random` is for tests.
 */
export function funnyName(used = [], random = Math.random) {
  const taken = new Set([...used].map((n) => n.toLowerCase()));
  const free = NAMES.filter((n) => !taken.has(n.toLowerCase()));
  const pool = free.length ? free : NAMES;
  return pool[Math.min(pool.length - 1, Math.floor(random() * pool.length))];
}

/** The animal name at the front of a take's name, if it has one. */
export function nameOf(base) {
  const first = String(base).split(" ")[0];
  return NAMES.some((n) => n.toLowerCase() === first.toLowerCase()) ? first : null;
}
