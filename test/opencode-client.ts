// The part of OpenCode's client its plugin calls: a prompt into a session, and a session's title. Each prompt the
// plugin sends lands in `prompts`, which a test reads in place of the conversation.
export function opencodeClient(title: string) {
  const prompts: { id: string; text: string }[] = [];
  const client = {
    session: {
      promptAsync: async ({ path, body }: { path: { id: string }; body: { parts: { type?: string; text: string }[] } }) => {
        prompts.push({ id: path.id, text: body.parts.map((p) => p.text).join('') });
        return { response: { status: 204 } };
      },
      get: async ({ path }: { path: { id: string } }) => ({ data: { id: path.id, title } }),
    },
  };
  return { client, prompts };
}
