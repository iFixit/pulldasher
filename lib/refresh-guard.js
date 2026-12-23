/**
 * Whether a socket may ask the server to refresh `repo`#`number` from GitHub.
 *
 * The socket must have completed `authenticate` (its token is only minted for
 * a logged-in session, and login enforces `requireOrg`/`requireTeam`), and the
 * pull must be one Pulldasher already tracks: in a repo it is configured to
 * watch, or one the DB already holds (pulls from org repos outside
 * `config.repos` arrive by webhook and show on the board too). Refresh spends
 * the server's GitHub token, so an arbitrary repo would let any client read
 * through it and burn its quota.
 *
 * `hasPull(repo, number)` resolves to whether the DB holds that pull; it is
 * only asked about repos outside `repos`.
 */
export async function mayRefresh(socket, repo, number, repos, hasPull = async () => false) {
   if (!socket || !socket.user) return false;
   if (typeof repo !== 'string') return false;
   const n = Number(number);
   if (!Number.isSafeInteger(n) || n <= 0) return false;
   const wanted = repo.toLowerCase();
   if (repos.some(r => String((r && r.name) || r).toLowerCase() === wanted)) return true;
   return Boolean(await hasPull(repo, n));
}
