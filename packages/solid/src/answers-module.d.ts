declare module "@solidjs/prerender/answers" {
  const answers: Record<string, () => Promise<{ default: string }>>;
  export default answers;
}
