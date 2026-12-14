// Records what GitHub answers for some pulls, over REST (git-manager's parse)
// and over GraphQL (lib/graphql-pulls.js), for test/graphql-pulls.test.js to
// replay. Reads only. Run from a checkout whose config.js has a token that
// reads the repo, and only for a public repo: the answers are committed.
//
//   node test/fixtures/graphql-pulls/record.js iFixit/pulldasher 473 477 ...
import { writeFileSync } from 'node:fs';
import gitManager from '../../../lib/git-manager.js';
import graphqlPulls from '../../../lib/graphql-pulls.js';

const [repo, ...numbers] = process.argv.slice(2);

// Leave out what parse never reads, to keep the fixture small: a user's or a
// repo's many URLs, diffs, all but a commit message's
// first line, and people's emails.
function trim(value, key) {
   if (Array.isArray(value)) return value.map(item => trim(item));
   if (key === 'message' && typeof value === 'string') return value.split('\n')[0];
   if (!value || typeof value !== 'object') return value;
   if (typeof value.login === 'string' && 'id' in value) {
      return { login: value.login, id: value.id, type: value.type };
   }
   if ((key === 'repo' || key === 'repository') && 'full_name' in value) {
      return { full_name: value.full_name, name: value.name, owner: trim(value.owner) };
   }
   const out = {};
   for (const [k, v] of Object.entries(value)) {
      if (
         ['_links', 'stats', 'patch', 'diff_hunk', 'email', 'verification'].includes(k) ||
         (k.endsWith('_url') && k !== 'html_url' && k !== 'target_url')
      )
         continue;
      out[k] = trim(v, k);
   }
   return out;
}
const rest = {};
const graphql = [];
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init = {}) => {
   const response = await realFetch(url, init);
   const body = await response.clone().json();
   const { pathname, search } = new URL(typeof url === 'string' ? url : url.url);
   if (pathname === '/graphql') {
      graphql.push({ variables: JSON.parse(init.body).variables, body: trim(body) });
   } else {
      rest[`${init.method || 'GET'} ${pathname}${search}`] = {
         status: response.status,
         link: response.headers.get('link'),
         // the token's own login stands in as the bot's
         body: pathname === '/user' ? { login: 'pulldasher-bot', id: 1 } : trim(body),
      };
   }
   return response;
};

for (const number of numbers) {
   await gitManager.parse(await gitManager.getPull(repo, Number(number)));
}
await graphqlPulls.getPulls(repo, numbers.map(Number));

const out = new URL('./pulls.json', import.meta.url);
writeFileSync(out, JSON.stringify({ repo, numbers: numbers.map(Number), rest, graphql }) + '\n');
console.log(
   'recorded %s REST answers and %s GraphQL answers',
   Object.keys(rest).length,
   graphql.length
);
