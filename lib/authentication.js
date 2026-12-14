import config from './config-loader.js';
import debug from './debug.js';
import gitManager from './git-manager.js';
import passport from 'passport';
import { Strategy as GitHubStrategy } from 'passport-github2';

const authDebug = debug('pulldasher:authentication');

const FAKE_USER = process.env.MOCK_AUTH_AS_USER;

passport.serializeUser(function (user, done) {
   done(null, user);
});

passport.deserializeUser(function (obj, done) {
   done(null, obj);
});

if (!FAKE_USER) {
   passport.use(
      new GitHubStrategy(
         {
            clientID: config.github.clientId,
            clientSecret: config.github.secret,
            callbackURL: config.callbackURL,
            // Since we only need to get the username to verify they are a member of
            // a team we don't need anything other than public info.
            scope: null,
         },
         function (accessToken, refreshToken, profile, done) {
            authDebug('Authenticating user: ' + profile.username);
            return done(null, profile);
         }
      )
   );
} else {
   authDebug('Using dummy authentication, pretending to be: ' + FAKE_USER);
}

let checkOrgMembershipRequirements;

if (config.github.requireTeam) {
   checkOrgMembershipRequirements = function (options) {
      options.team_slug = config.github.requireTeam;
      return gitManager.github.teams.getMembershipForUserInOrg(options);
   };
} else {
   checkOrgMembershipRequirements = gitManager.github.orgs.checkMembershipForUser;
}

// Resolves (204) when `user.username` is in the configured org/team, rejects
// (404) otherwise -- the same check the web login runs. Exported so the
// /api/v1 Bearer auth gates on identical org membership.
export function confirmOrgMembership(user) {
   return checkOrgMembershipRequirements({
      org: config.github.requireOrg,
      username: user.username,
   });
}

export default {
   passport,
   setupRoutes: function (app) {
      app.get('/auth/github', passport.authenticate('github'));
      app.get('/auth/github/callback', function (req, res, next) {
         passport.authenticate('github', function (err, user) {
            if (err) {
               authDebug('Error: ' + err);
               return next(err);
            }

            if (user === undefined) {
               authDebug('Bad user');
               return next('Bad user');
            }

            authDebug('Authenticated with github: ' + user.username);
            let afterMembershipValidation;

            // If the config requires org membership, check that the
            // user belongs to that org. Otherwise just log in.
            if (config.github.requireOrg) {
               afterMembershipValidation = confirmOrgMembership(user).then(() =>
                  authDebug('Authenticated with org: ' + user.username)
               );
            } else {
               afterMembershipValidation = Promise.resolve();
            }

            afterMembershipValidation
               .then(() => {
                  req.logIn(user, function () {
                     authDebug('Got login from ' + user.username);

                     // Redirect user to original URL. Fallback to '/' if DNE.
                     const redirectUrl = req.session.auth_redirect;
                     delete req.session.auth_redirect;

                     res.redirect(redirectUrl || '/');
                  });
               })
               .catch(err => {
                  next(err);
               });
         })(req, res, next);
      });

      // Ensure index is authenticated.
      const auth = function (req, res, next) {
         if (req.isAuthenticated()) {
            return next();
         }
         if (FAKE_USER) {
            req.user = { username: FAKE_USER };
            return next();
         }

         // Store original URL for post-auth redirect
         req.session.auth_redirect = req.originalUrl;
         res.redirect('/auth/github');
      };
      app.get('/', auth);
      // the legacy v1 board runs at /v1 — gate its page the same as the root so
      // an unauthenticated hit redirects to GitHub login instead of loading a
      // board that can't fetch its token
      app.get('/v1', auth);
      app.get('/v1/', auth);
      app.get('/token', auth);
      // Same auth gate as /token: register the middleware here, ahead of the
      // route's real handler in app.js (Express runs same-path GET handlers in
      // registration order), so the query never runs for an unauthenticated request.
      app.get('/stats-history', auth);
      app.get('/merged-data', auth);
      app.get('/user-names', auth);
      app.get('/projects-data', auth);
      app.get('/retro-data', auth);
      app.get('/work-data', auth);
      app.get('/issue-search', auth);
      app.get('/project-work', auth);
      app.get('/project-standing', auth);
      app.get('/roadmap', auth);
      app.get('/roadmap/:id/updates', auth);
      app.get('/initiatives', auth);
      app.get('/settings', auth);
   },
};
