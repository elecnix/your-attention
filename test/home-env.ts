// A home for one test, and the way back to the one it found.
//
// The runner gives every test process a temporary home (#275), so a test that points the inbox at a folder of its own
// must put back the value it found rather than delete it. A test that deleted the variable handed every later test in
// the same process the real home, which is how fixtures reached `~/.your-attention/secrets/` in the first place.
export function setHome(home: string, env: NodeJS.ProcessEnv = process.env): () => void {
  const saved = env['YOUR_ATTENTION_HOME'];
  env['YOUR_ATTENTION_HOME'] = home;
  return () => {
    if (saved === undefined) delete env['YOUR_ATTENTION_HOME'];
    else env['YOUR_ATTENTION_HOME'] = saved;
  };
}
