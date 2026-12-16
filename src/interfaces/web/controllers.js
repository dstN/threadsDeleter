import crypto from 'node:crypto';
import { OAuthProvider } from '../../infrastructure/auth/oauthProvider.js';
import { validateAccessToken, assertMediaId } from '../../infrastructure/threads/threadsClient.js';
import { fetchReplies, VALID_TYPES } from '../../core/services/replyService.js';
import { deleteReplies } from '../../core/services/deleteService.js';
import { createRateLimiter } from '../../core/services/rateLimiter.js';
import { DeletionReport } from '../../core/domain/deletionReport.js';
import { parseSignedRequest } from '../../infrastructure/auth/signedRequest.js';

// ─── Helpers ─────────────────────────────────────────────────

function extractToken(req) {
	return req.body.token || req.query.token;
}

function extractUser(req) {
	try {
		const u = req.body.user || req.query.user;
		if (typeof u === 'string') return JSON.parse(u);
		return u || {};
	} catch {
		return {};
	}
}

const STATE_COOKIE = 'oauth_state';

function isMediaId(id) {
	try {
		assertMediaId(id);
		return true;
	} catch {
		return false;
	}
}

function readCookie(req, name) {
	const header = req.headers.cookie || '';
	for (const part of header.split(';')) {
		const [k, ...v] = part.trim().split('=');
		if (k === name) return v.join('=');
	}
	return null;
}

function safeEqual(a, b) {
	const x = Buffer.from(String(a));
	const y = Buffer.from(String(b));
	return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function isHttps(req) {
	return req.secure || req.headers['x-forwarded-proto'] === 'https';
}

function stateCookie(value, maxAge, secure) {
	return `${STATE_COOKIE}=${value}; Path=/auth; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
}

// ─── Public pages ────────────────────────────────────────────

/** GET / — Login page */
export function loginPage(req, res) {
	res.render('login', { title: 'Login', error: null });
}

/** POST /auth/token — Direct token authentication */
export function tokenLogin(req, res) {
	const { token } = req.body;
	if (!token || token.trim().length < 10) {
		return res.render('login', {
			title: 'Login',
			error: 'Please enter a valid access token.',
		});
	}
	// Render success page to store token client-side and redirect
	res.render('oauth_success', {
		token: token.trim(),
		user: {}, // We don't have user details yet, dashboard will fetch them if needed? No, we need them.
		// Actually dashboard fetches them if missing?
		// Let's pass empty user, dashboard will validate token and get user.
	});
}

/** GET /auth/login — Start OAuth flow */
export function oauthLogin(req, res) {
	const provider = new OAuthProvider();
	// The state is bound to this browser with a short-lived cookie and checked
	// in the callback, so a callback URL prepared by someone else is rejected.
	const state = crypto.randomUUID();
	res.setHeader('Set-Cookie', stateCookie(state, 600, isHttps(req)));
	const url = provider.getAuthorizationUrl(state);
	res.redirect(url);
}

/** GET /auth/callback — OAuth callback */
export function oauthCallback(logger) {
	return async (req, res) => {
		try {
			const { code, state } = req.query;
			const expected = readCookie(req, STATE_COOKIE);
			res.setHeader('Set-Cookie', stateCookie('', 0, isHttps(req)));
			if (typeof code !== 'string' || typeof state !== 'string' || !expected || !safeEqual(state, expected)) {
				throw new Error('Invalid OAuth state. Please start the login again.');
			}

			const provider = new OAuthProvider();
			const { accessToken, userId } = await provider.exchangeCode(code);

			// Fetch basic user profile to store in session storage
			// We can't use threadsClient here without a circular dep?
			// validateAccessToken does "me" call.
			let user = { id: userId, username: 'user' };
			try {
				user = await validateAccessToken(accessToken, logger);
			} catch (e) {
				logger.warn('Failed to fetch user profile during callback', e);
			}

			res.setHeader('Cache-Control', 'no-store');
			res.render('oauth_success', {
				token: accessToken,
				user: user,
			});
		} catch (err) {
			logger.error({ action: 'oauth_callback_error', error: err.message });
			res.render('login', {
				title: 'Login',
				error: `OAuth failed: ${err.message}`,
			});
		}
	};
}

/** GET /auth/logout */
export function logout(req, res) {
	// Render a page that clears sessionStorage and redirects to /
	res.send(`
        <script>
            sessionStorage.removeItem('threads_token');
            sessionStorage.removeItem('threads_user');
            window.location.href = '/';
        </script>
    `);
}

// ─── Protected pages (Stateless) ─────────────────────────────

/** GET /dashboard — Loader page (checks storage) */
export function dashboardLoader(req, res) {
	res.render('loader');
}

/** POST /dashboard — Main deletion interface */
export function dashboard(logger) {
	return async (req, res) => {
		try {
			const token = extractToken(req);
			// Retrieve user from body or fetch if missing?
			// If checking storage, we have user.
			let user = extractUser(req);

			if (!token) throw new Error('No access token provided.');

			// optional: re-validate every time?
			// API limits. Better to trust the token if we have it?
			// "validateAccessToken" checks "me" endpoint.
			// Let's do it to ensure token is valid.
			user = await validateAccessToken(token, logger);

			res.render('dashboard', {
				title: 'Dashboard',
				user,
				types: VALID_TYPES,
				error: null,
				token: token,
				csrfToken: 'stateless', // Not used really
			});
		} catch (err) {
			logger.error({ action: 'dashboard_error', error: err.message });
			res.render('login', {
				title: 'Login',
				error: `Login failed: ${err.message}`,
			});
		}
	};
}

/** POST /preview — Fetch items and show selectable preview */
export function previewItems(logger) {
	return async (req, res) => {
		try {
			const token = extractToken(req);
			const user = extractUser(req);

			if (!token) return res.redirect('/');

			const type = VALID_TYPES.includes(req.body.type) ? req.body.type : 'replies';
			const limit = Math.min(Math.max(parseInt(req.body.limit) || 100, 1), 100);
			const dryRun = req.body.dryRun === 'on' || req.body.dryRun === 'true';
			const minLikesRaw = req.body.minLikes;
			const minLikes = minLikesRaw ? parseInt(minLikesRaw) : undefined;

			// Fetch items
			const items = await fetchReplies(token, limit, logger, { type, minLikes });

			const previewItems = items.map((item) => ({
				id: item.id,
				text: item.text || '',
				timestamp: item.timestamp,
				media_type: item.media_type,
				is_reply: item.is_reply,
				likes: item.likes ?? null,
			}));
			const previewOpts = { type, limit, dryRun, minLikes };

			if (items.length === 0) {
				// Render results directly with empty report
				const report = new DeletionReport({
					meta: { type, dryRun, message: 'No items found.' },
				}).toJSON();
				report.items = [];

				return res.render('results', {
					title: 'Results',
					report,
					token,
					user,
				});
			}

			res.render('preview', {
				title: 'Preview',
				items: previewItems,
				opts: previewOpts,
				user: user,
				token: token,
				// Pass items as JSON string to preserve state across POST
				itemsJSON: JSON.stringify(previewItems),
			});
		} catch (err) {
			logger.error({ action: 'preview_error', error: err.message });
			res.render('dashboard', {
				title: 'Dashboard',
				user: extractUser(req),
				types: VALID_TYPES,
				error: err.message,
				token: extractToken(req),
				csrfToken: 'stateless',
			});
		}
	};
}

/** POST /delete — Execute deletion (only selected items from preview) */
export function executeDelete(logger) {
	return async (req, res) => {
		try {
			const token = extractToken(req);
			const user = extractUser(req);
			if (!token) return res.redirect('/');

			// Reconstruct state from body
			const opts = {
				type: req.body.type, // passed as hidden
				limit: req.body.limit,
				dryRun: req.body.dryRun === 'true',
			};

			// Get selected IDs from checkboxes
			let selectedIds = req.body.selectedItems || [];
			if (typeof selectedIds === 'string') selectedIds = [selectedIds];

			// Get the full item data from body JSON
			// Note: Vulnerable to tampering if valid IDs passed?
			// Yes, user can modify hidden JSON. But they can only delete items they own (API check).
			// Server should ideally re-fetch or verify.
			// But strict verifying defeats the "Stateless" perf benefit.
			// Items are just IDs + Metadata. Deletion logic only uses IDs.
			// The metadata is for the REPORT.
			// itemsJSON comes back from the browser, so it is untrusted: keep only
			// entries whose id is a numeric Threads media ID.
			const parsed = JSON.parse(req.body.itemsJSON || '[]');
			const allItems = (Array.isArray(parsed) ? parsed : []).filter((item) => item && isMediaId(item.id));
			const itemsToDelete = allItems.filter((item) => selectedIds.includes(item.id));

			if (itemsToDelete.length === 0) {
				// Return to dashboard or results?
				return res.redirect('/'); // Hard to redirect with POST data. Just go home.
			}

			// Delete selected items
			const rateLimiter = createRateLimiter(logger);
			const result = await deleteReplies(itemsToDelete, token, rateLimiter, logger, { dryRun: opts.dryRun });

			const report = new DeletionReport({
				deleted: result.deleted,
				skipped: result.skipped,
				failed: result.failed,
				meta: { type: opts.type, dryRun: opts.dryRun, limit: opts.limit },
			});

			// Store report + detailed items for the results view
			const reportJson = report.toJSON();
			const deletedItems = allItems.filter((item) => result.deleted.includes(item.id));
			const skippedItems = allItems.filter((item) => result.skipped.includes(item.id));
			const failedItems = result.failed.map((f) => {
				const item = allItems.find((i) => i.id === f.id) || { id: f.id };
				return { ...item, error: f.error };
			});

			reportJson.items = {
				deleted: deletedItems,
				skipped: skippedItems,
				failed: failedItems,
			};

			res.render('results', {
				title: 'Results',
				report: reportJson,
				token,
				user,
			});
		} catch (err) {
			logger.error({ action: 'delete_error', error: err.message });
			res.render('dashboard', {
				title: 'Dashboard',
				user: extractUser(req),
				types: VALID_TYPES,
				error: err.message,
				token: extractToken(req),
				csrfToken: 'stateless',
			});
		}
	};
}

// ─── Meta Compliance ──────────────────────────────────────────

/** POST /auth/deauthorize — Called when user removes app */
export function deauthorizeCallback(logger) {
	return (req, res) => {
		const signedRequest = req.body.signed_request;
		const data = parseSignedRequest(signedRequest);
		if (!data) return res.status(400).send('Invalid request');
		logger.info({ action: 'user_deauthorized', userId: data.user_id });
		res.json({ success: true });
	};
}

/** POST /auth/data-deletion — Called when user requests data deletion */
export function dataDeletionCallback(logger) {
	return (req, res) => {
		const signedRequest = req.body.signed_request;
		const data = parseSignedRequest(signedRequest);
		if (!data) return res.status(400).send('Invalid request');
		const confirmationCode = data.user_id || 'unknown';
		const statusUrl = `${req.protocol}://${req.get('host')}/deletion-status/${confirmationCode}`;
		logger.info({ action: 'data_deletion_request', userId: data.user_id, code: confirmationCode });
		res.json({ url: statusUrl, confirmation_code: confirmationCode });
	};
}

/** GET /deletion-status/:code */
export function deletionStatusPage(req, res) {
	// The confirmation code is the numeric Meta user id (see dataDeletionCallback).
	const { code } = req.params;
	if (!/^[A-Za-z0-9_-]{1,64}$/.test(code)) {
		return res.status(400).send('Invalid confirmation code');
	}
	res.render('deletion_status', {
		title: 'Data Deletion Status',
		code,
	});
}
