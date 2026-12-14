import { io, type Socket } from 'socket.io-client';
import type {
   InitializePayload,
   PullData,
   RefreshAllProgress,
   TokenResponse,
} from '../../../shared/types';
import { isDummy, loadDummy, dummyUser } from './dummy';
import { readSessionStorage, writeSessionStorage } from '../storage';

export type ConnectionState = 'connecting' | 'connected' | 'disconnected' | 'error';

/** Thrown by the token fetch when the app SESSION is dead (a redirect into the
 * OAuth flow, or a 401) -- distinct from a transient network/5xx failure, so
 * only this one flips the "sign in again" banner. */
class AuthExpiredError extends Error {
   constructor(status: number) {
      super(`session expired (${status})`);
      this.name = 'AuthExpiredError';
   }
}

export interface Backend {
   /** Resolves once we know who the viewer is (the /token user). */
   whoami: () => Promise<string>;
   /** Streams the initial snapshot, then one pull per change. */
   onPulls: (handler: (payload: InitializePayload | PullData) => void) => void;
   onConnection: (handler: (state: ConnectionState) => void) => () => void;
   /** Streams whether the app session is dead (a /token redirect or 401 on
    * (re)auth), so the UI can say "sign in again" instead of "retrying". */
   onAuthExpired: (handler: (expired: boolean) => void) => () => void;
   refreshPull: (repo: string, number: number) => void;
   /** Ask the server to bring the board to GitHub's state. Every board hears
    * how far it got through onRefreshAll. */
   refreshAll: () => void;
   onRefreshAll: (handler: (progress: RefreshAllProgress) => void) => () => void;
   /** Ask to review a pull. The server derives the login from the socket's
    * own auth — no login argument here. A claim is a GitHub review request
    * the reviewer made on themselves (see types.ts's review_requests), so it
    * has no client-side TTL: it clears when the review is submitted,
    * released, or removed on GitHub, same as any other review request. */
   claimReview: (repo: string, number: number) => void;
   releaseReview: (repo: string, number: number) => void;
   /** Calls `handler` when something the Projects tab shows changed on the
    * server (a roadmap write, an issue added, a setting, a sync), so open
    * boards fetch it again; returns the unsubscribe. */
   onProjectsChanged: (handler: () => void) => () => void;
   /** Calls `handler` with the new developer roster when someone saves it,
    * so open boards re-derive who owes a review; returns the unsubscribe. */
   onDeveloperTeams: (handler: (teams: Record<string, string[]> | undefined) => void) => () => void;
}

function liveBackend(): Backend {
   let socket: Socket | null = null;
   let token: Promise<TokenResponse> | null = null;

   const getToken = () => {
      token =
         token ??
         // the redirect isn't followed: it goes to GitHub, cross-site, and a
         // blocked hop would read as a network blip and retry forever
         fetch('/token', { redirect: 'manual' }).then(async r => {
            // an expired session redirects toward the OAuth flow (or 401s)
            // instead of returning JSON (a server restart drops every
            // session). Separate that dead-session case from a transient
            // network/5xx failure, so only the former says "sign in again"
            // while a blip keeps retrying quietly.
            if (r.type === 'opaqueredirect' || r.redirected || r.status === 401) {
               throw new AuthExpiredError(r.status);
            }
            if (!r.ok) throw new Error(`token fetch failed: ${r.status}`);
            const t = (await r.json()) as TokenResponse;
            if (!t.socketToken) throw new Error('token response missing socketToken');
            return t;
         });
      // a failed fetch must not poison the cache: the next caller retries
      // instead of replaying tonight's rejection forever
      token.catch(() => {
         token = null;
      });
      return token;
   };

   let onState: ((state: ConnectionState) => void) | null = null;
   let onAuth: ((expired: boolean) => void) | null = null;

   // Overnight, the app session cookie can expire while the tab sleeps; the
   // socket then reconnects fine but /token fails and the board would sit on
   // "retrying" forever. A visible, online tab whose token keeps failing gets
   // ONE reload per 5 minutes: the page-level auth gate re-runs the OAuth
   // handshake (silent with a live GitHub session) and comes back signed in.
   const RELOAD_AT_KEY = 'pd2.authReloadAt';
   const maybeReloadForAuth = () => {
      if (document.visibilityState !== 'visible' || !navigator.onLine) return;
      const last = Number(readSessionStorage(RELOAD_AT_KEY) || 0);
      if (Date.now() - last < 5 * 60_000) return;
      writeSessionStorage(RELOAD_AT_KEY, String(Date.now()));
      location.reload();
   };

   // The auth handshake retries on its own: a socket that reconnected after a
   // sleep is useless until 'authenticate' lands, so a token failure backs
   // off (2s → 30s cap) instead of giving up after one shot. A new connect or
   // a disconnect always resets the loop.
   let authRetry: ReturnType<typeof setTimeout> | null = null;
   const clearAuthRetry = () => {
      if (authRetry != null) clearTimeout(authRetry);
      authRetry = null;
   };
   const authenticate = (attempt = 0) => {
      // Socket tokens are single-use and expire quickly: re-fetch on every
      // (re)connect rather than reusing the first one.
      token = null;
      getToken().then(
         t => {
            // a valid /token proves the app session is alive again, and
            // clears a "live updates lost" a failed attempt left up
            onAuth?.(false);
            onState?.('connected');
            // authenticate() only runs from the socket's own connect handler
            socket?.emit('authenticate', t.socketToken);
         },
         (err: unknown) => {
            // a dead session (redirect/401) is "sign in again", not "retrying";
            // a transient failure leaves authFailed alone and just backs off
            if (err instanceof AuthExpiredError) onAuth?.(true);
            onState?.('error');
            if (attempt >= 1) maybeReloadForAuth();
            clearAuthRetry();
            authRetry = setTimeout(
               () => authenticate(attempt + 1),
               Math.min(30_000, 2_000 * 2 ** attempt)
            );
         }
      );
   };

   // how many board snapshots this socket has had: the first is the connect,
   // every later one a reconnect. Counted here, before any subscriber, since
   // subscribers often start only after the first one arrived.
   let snapshots = 0;
   const getSocket = () => {
      if (socket) return socket;
      socket = io();
      socket.on('initialize', () => snapshots++);
      socket.on('connect', () => {
         clearAuthRetry();
         authenticate();
      });
      socket.on('disconnect', () => clearAuthRetry());
      socket.on('connect_error', () => onState?.('error'));
      // Chrome freezes background tabs and laptops sleep; on wake, socket.io
      // would sit out the rest of its backoff before trying again. Any wake
      // signal — the tab becoming visible, the window refocusing, the network
      // returning — skips the wait and reconnects now.
      const wake = () => {
         if (socket && !socket.connected) socket.connect();
         // connected but waiting out a sign-in retry: try now (as a retry, so
         // a dead session can reload the page and sign back in)
         else if (socket && authRetry != null) {
            clearAuthRetry();
            authenticate(1);
         }
      };
      document.addEventListener('visibilitychange', () => {
         if (document.visibilityState === 'visible') wake();
      });
      window.addEventListener('focus', wake);
      window.addEventListener('online', wake);
      return socket;
   };

   return {
      whoami: () => getToken().then(t => t.user),
      onPulls(handler) {
         const s = getSocket();
         s.on('initialize', (data: InitializePayload) => handler(data));
         s.on('pullChange', (pull: PullData) => handler(pull));
      },
      onProjectsChanged(handler) {
         const s = getSocket();
         // a change sent while the socket was down is never replayed, so a
         // reconnect (any snapshot after the first, counted socket-wide)
         // fetches again, even for a subscriber that started after the first
         const reconnected = () => {
            if (snapshots > 1) handler();
         };
         s.on('projectsChanged', handler);
         s.on('initialize', reconnected);
         return () => {
            s.off('projectsChanged', handler);
            s.off('initialize', reconnected);
         };
      },
      onDeveloperTeams(handler) {
         const s = getSocket();
         const heard = (data: { developerTeams?: Record<string, string[]> }) =>
            handler(data.developerTeams);
         s.on('developerTeamsChanged', heard);
         return () => {
            s.off('developerTeamsChanged', heard);
         };
      },
      onConnection(handler) {
         onState = handler;
         const s = getSocket();
         const connected = () => handler('connected');
         const disconnected = () => handler('disconnected');
         const connecting = () => handler('connecting');
         s.on('connect', connected);
         s.on('disconnect', disconnected);
         s.io.on('reconnect_attempt', connecting);
         return () => {
            onState = null;
            s.off('connect', connected);
            s.off('disconnect', disconnected);
            s.io.off('reconnect_attempt', connecting);
         };
      },
      onAuthExpired(handler) {
         onAuth = handler;
         return () => {
            onAuth = null;
         };
      },
      refreshPull(repo, number) {
         getSocket().emit('refresh', repo, number);
      },
      refreshAll() {
         getSocket().emit('refreshAll');
      },
      onRefreshAll(handler) {
         const s = getSocket();
         s.on('refreshAllProgress', handler);
         return () => {
            s.off('refreshAllProgress', handler);
         };
      },
      claimReview(repo, number) {
         getSocket().emit('claimReview', repo, number);
      },
      releaseReview(repo, number) {
         getSocket().emit('releaseReview', repo, number);
      },
   };
}

function dummyBackend(): Backend {
   let emit: ((payload: InitializePayload | PullData) => void) | null = null;
   let loaded: InitializePayload | null = null;
   let onPress: ((progress: RefreshAllProgress) => void) | null = null;
   let pressing = false;

   /** Mutate one dummy pull in place and re-emit it through the normal
    * pullChange path — the dummy board's stand-in for a server round trip
    * (a claim/release now travels as a pull update, not a separate map). */
   function updatePull(repo: string, number: number, fn: (pull: PullData) => PullData) {
      if (!loaded) return;
      const idx = loaded.pulls.findIndex(p => p.repo === repo && p.number === number);
      if (idx === -1) return;
      const next = fn(loaded.pulls[idx]);
      loaded.pulls[idx] = next;
      emit?.(next);
   }

   return {
      // one person on the dummy board: nobody else's writes to hear, so
      // nothing to unsubscribe from either
      // the dummy roadmap's writes say it (model/roadmapData.ts announcing)
      onProjectsChanged(handler) {
         window.addEventListener('pd:projectsChanged', handler);
         return () => window.removeEventListener('pd:projectsChanged', handler);
      },
      // the dummy roster never changes
      onDeveloperTeams: () => () => undefined,
      whoami: () => Promise.resolve(dummyUser()),
      onPulls(handler) {
         emit = handler;
         void loadDummy().then(payload => {
            loaded = payload;
            handler(payload);
            // Seed one pre-existing claim by a fixture teammate on a
            // deterministic reviewable pull, so "X is reading it" is
            // QA-able without a second client — a beat after load so it
            // reads as someone already at their desk, not a race with the
            // initial render.
            setTimeout(() => {
               const target = payload.pulls.find(
                  p =>
                     p.state === 'open' &&
                     !p.draft &&
                     p.user.login !== dummyUser() &&
                     p.status.allCR.filter(s => s.data.active).length < p.status.cr_req
               );
               if (!target) return;
               updatePull(target.repo, target.number, pull => ({
                  ...pull,
                  review_requests: [
                     ...(pull.review_requests ?? []),
                     { login: 'dummy-teammate', at: Math.floor(Date.now() / 1000), self: true },
                  ],
               }));
            }, 500);
         });
      },
      onConnection(handler) {
         handler('connected');
         return () => undefined;
      },
      onAuthExpired() {
         return () => undefined;
      },
      refreshPull(repo, number) {
         // The dummy data is static: re-emit the same pull, as a server would
         // after refetching it.
         const pull = loaded?.pulls.find(p => p.repo === repo && p.number === number);
         if (pull) setTimeout(() => emit?.(pull), 300);
      },
      refreshAll() {
         // No GitHub behind the dummy board: play a press that finds 4 pulls
         // to refetch, waits on the rate limit once and has one fail, so
         // every state of the status line shows.
         if (pressing) return;
         pressing = true;
         const at = (ms: number, p: RefreshAllProgress) => setTimeout(() => onPress?.(p), ms);
         const step = (done: number, failed = 0) => ({ done, total: 4, failed, skipped: 0 });
         at(0, { state: 'checking', done: 0, total: 0, failed: 0, skipped: 0 });
         at(1200, { state: 'refreshing', ...step(0) });
         at(1700, { state: 'refreshing', ...step(1) });
         at(2200, { state: 'refreshing', ...step(2) });
         at(2700, { state: 'waiting', until: Date.now() + 6000, ...step(2) });
         at(5700, { state: 'refreshing', ...step(3) });
         at(6200, { state: 'refreshing', ...step(4, 1) });
         setTimeout(() => {
            pressing = false;
            onPress?.({ state: 'done', ...step(4, 1) });
         }, 6300);
      },
      onRefreshAll(handler) {
         onPress = handler;
         return () => {
            onPress = null;
         };
      },
      claimReview(repo, number) {
         updatePull(repo, number, pull => ({
            ...pull,
            requested_reviewers: [...new Set([...(pull.requested_reviewers ?? []), dummyUser()])],
            review_requests: [
               ...(pull.review_requests ?? []).filter(r => r.login !== dummyUser()),
               { login: dummyUser(), at: Math.floor(Date.now() / 1000), self: true },
            ],
         }));
      },
      releaseReview(repo, number) {
         updatePull(repo, number, pull => ({
            ...pull,
            requested_reviewers: (pull.requested_reviewers ?? []).filter(l => l !== dummyUser()),
            review_requests: (pull.review_requests ?? []).filter(r => r.login !== dummyUser()),
         }));
      },
   };
}

export const backend: Backend = isDummy() ? dummyBackend() : liveBackend();
