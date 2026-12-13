// The trial CI Worker. A push to the Artifacts repository starts the Workflow, so the Worker serves no request.
export { CiSandbox } from '@cloudflare/ci/worker';
export { CI } from './pipeline.ts';
export { Measure } from './measure.ts';

export default {
  fetch: () => new Response('Not found', { status: 404 }),
};
