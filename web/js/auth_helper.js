import { api } from "/scripts/api.js";

let _cachedCsrfToken = null;
let _tokenPromise = null;

export async function getCsrfToken() {
    if (_cachedCsrfToken) {
        return _cachedCsrfToken;
    }
    if (_tokenPromise) {
        return _tokenPromise;
    }
    _tokenPromise = (async () => {
        try {
            let resp = await api.fetchApi("/saturnnodes/auth/token");
            if (resp.ok) {
                const data = await resp.json();
                _cachedCsrfToken = data.csrf_token || "";
                return _cachedCsrfToken;
            }
            console.warn("[SaturnNodes Auth] Failed to fetch CSRF token: HTTP", resp.status);
        } catch (e) {
            console.warn("[SaturnNodes Auth] Could not fetch CSRF token:", e);
        } finally {
            _tokenPromise = null;
        }
        return "";
    })();
    return _tokenPromise;
}

export async function authenticatedFetch(endpoint, options = {}) {
    const buildOpts = (token) => {
        const opts = { ...options };
        opts.headers = { ...(opts.headers || {}) };
        if (token) {
            opts.headers["X-SaturnNodes-CSRF-Token"] = token;
        }
        return opts;
    };

    const token = await getCsrfToken();
    const resp = await api.fetchApi(endpoint, buildOpts(token));
    if (resp && resp.status === 403) {
        _cachedCsrfToken = null;
        const freshToken = await getCsrfToken();
        if (freshToken && freshToken !== token) {
            return api.fetchApi(endpoint, buildOpts(freshToken));
        }
    }
    return resp;
}

