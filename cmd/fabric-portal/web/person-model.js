// How a principal is named where people read it: the caller is 「我」, and an
// identifier made for machines is cut short. Tested by testdata/views_test.mjs.
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const me = "我";

let signedIn;
export const signIn = principal => { signedIn = principal; };

const key = principal => principal.issuer + "\n" + principal.subject;

function cut(subject) {
  if (uuid.test(subject)) return subject.slice(0, 8);
  return subject.length > 24 ? subject.slice(0, 12) + "…" : subject;
}

const named = (principal, self) => self && key(principal) === key(self) ? me : cut(principal.subject);

export const fullName = principal => "主体 " + principal.subject + "，签发方 " + principal.issuer;

// personName is the name of a principal in a list of them, among: two that
// would be called the same are both written out in full.
export function personName(principal, self = signedIn, among = []) {
  if (!principal?.subject) return "";
  const name = named(principal, self);
  if (!among.some(other => other && key(other) !== key(principal) && named(other, self) === name)) return name;
  const twoIssuers = among.some(other => other && other.subject === principal.subject && other.issuer !== principal.issuer);
  return twoIssuers ? principal.subject + "（" + principal.issuer + "）" : principal.subject;
}

// findPerson answers who is meant by 「我」, or by a short identifier that
// only one of the known has. Nothing where the words are to be taken as typed.
export function findPerson(words, known, self = signedIn) {
  const typed = words.trim();
  if (typed === me) return self;
  const people = known.filter(Boolean);
  if (people.some(one => one.subject === typed)) return undefined;
  const bare = text => text.replace(/…$/, "").toLowerCase();
  const found = new Map(people.filter(one => cut(one.subject) !== one.subject && bare(cut(one.subject)) === bare(typed))
    .map(one => [key(one), one]));
  return found.size === 1 ? [...found.values()][0] : undefined;
}

// choosable are the people a form offers to name: the caller first, then who is
// known, each once and without those it is not about.
export function choosable({ self = signedIn, known = [], except = [] } = {}) {
  const left = new Set(except.map(key));
  const people = new Map([self, ...known].filter(who => who && !left.has(key(who))).map(who => [key(who), who]));
  return [...people.values()];
}

// isMe says whether a principal is the caller.
export const isMe = (principal, self = signedIn) => Boolean(principal && self) && key(principal) === key(self);

// namesMe says whether what was typed to search for somebody means the caller.
export const namesMe = (principal, words, self = signedIn) => words === me && Boolean(self) && key(principal) === key(self);
