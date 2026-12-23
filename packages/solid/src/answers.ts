// The artifacts the server reads, by path. Empty here: a hybrid
// build with the prerender plugin puts its own module in this one's place.
export type Answers = Record<string, () => Promise<{ default: string }>>;

const answers: Answers = {};
export default answers;
