// A test that never settles and keeps an interval alive, as a stuck inbox would. The integration flags must end it.
import { it } from 'node:test';

it('waits on an answer that never comes', () => new Promise<void>(() => { setInterval(() => {}, 1000); }));
