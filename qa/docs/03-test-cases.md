# DevRadar — Detailed Test Cases

Granular, executable-by-hand test cases. Each maps to a Requirement ID and a BDD scenario in `02-test-scenarios.md`. IDs are stable — reference them from bug reports and traceability matrices.

Legend: **P** = Priority (P1 highest), **Type** = Functional / Regression / Integration / Exploratory

---

## TC-001 — Register the signed-in developer
- **Requirement:** FR-1.1, FR-1.2, US-3 (`dev/docs/03-auth-spec.md`)
- **Type:** Functional | **P1**
- **Preconditions:** Backend running, MongoDB empty of this username, signed in with GitHub as `gaearon` (session token from `POST /auth/token`).
- **Steps:**
  1. `POST /devs` with `Authorization: Bearer <token>` and `{ techs: "ReactJS, Redux", latitude: -23.5505, longitude: -46.6333 }`
  2. Inspect response body.
- **Expected result:** Status 200. `github_username` is the token's login. `name`, `avatar_url`, `bio` are the GitHub profile captured at sign-in (a null name falls back to the login); no call to GitHub's `GET /users/:username`. `techs` = `["ReactJS", "Redux"]` (trimmed). `location.type` = `"Point"`, `location.coordinates` = `[-46.6333, -23.5505]`.
- **Automated:** `registration.feature` ("Register as the signed-in user with the profile captured at sign-in", "Sign in through GitHub, then register: ...").

## TC-002 — Duplicate registration returns existing record, does not duplicate
- **Requirement:** FR-1.3
- **Type:** Functional | **P1**
- **Steps:**
  1. Signed in as `gaearon`, register.
  2. Register again with different `techs`.
  3. `GET /devs` and count entries with `github_username: "gaearon"`.
- **Expected result:** Step 2 returns 200 with the **original** record (techs unchanged). Step 3 shows exactly 1 matching entry. Since auth slice 6 the record is matched by the GitHub account id; a legacy record created before sign-in as `gaearon` (no id) is matched case-insensitively and claimed by the owner signing in as `Gaearon` (US-8, same `_id` and techs, login now `Gaearon`). See TC-034.

## TC-003 — Techs string parsing trims whitespace
- **Requirement:** FR-1.4
- **Type:** Functional | **P2**
- **Steps:** Register with `techs: " ReactJS ,  Node.js,Redux "`.
- **Expected result:** Persisted `techs` = `["ReactJS", "Node.js", "Redux"]`, no leading/trailing whitespace.

## TC-004 — New registration notifies matching nearby connected client
- **Requirement:** FR-1.6, FR-4.3
- **Type:** Integration | **P1**
- **Preconditions:** A signed-in WebSocket client connected with `latitude/longitude` within 10km and `techs` overlapping the soon-to-be-registered dev.
- **Steps:**
  1. Open WebSocket connection with handshake query `{ latitude, longitude, techs: "ReactJS" }` and handshake `auth: { token }` (since auth slice 4).
  2. `POST /devs` a new developer with techs including `"ReactJS"` within 10km of the socket's coordinates.
  3. Listen for a `new-dev` event on the socket.
- **Expected result:** `new-dev` event received within 2s, payload matches the created developer.

## TC-005 — Notification NOT sent when outside 10km
- **Requirement:** FR-4.3
- **Type:** Integration | **P1**
- **Steps:** Same as TC-004 but socket coordinates > 10km from the new dev (e.g., São Paulo vs. Rio de Janeiro, ~360km apart).
- **Expected result:** No `new-dev` event received within a 3s timeout window.

## TC-006 — Notification NOT sent when techs don't overlap
- **Requirement:** FR-4.3
- **Type:** Integration | **P1**
- **Steps:** Socket watching `"Python"`; new dev registered with `techs: "ReactJS"` at the same coordinates.
- **Expected result:** No `new-dev` event received.

## TC-007 — List all developers, unfiltered
- **Requirement:** FR-2.1
- **Type:** Functional | **P2**
- **Steps:** Seed 3 developers in different cities. `GET /devs` with a session token (required since auth slice 4, TC-027).
- **Expected result:** Status 200, array of 3, regardless of any location.

## TC-008 — Search returns only nearby + matching-tech developers
- **Requirement:** FR-3.1–FR-3.3
- **Type:** Functional | **P1**
- **Steps:** Seed developers per the scenario background in `02-test-scenarios.md`. `GET /search?latitude=-23.5505&longitude=-46.6333&techs=ReactJS` with a session token (required since auth slice 4).
- **Expected result:** Only `near-match` returned; `near-no-tech` and `far-match` excluded.

## TC-009 — Search with no matching tech returns empty array
- **Requirement:** FR-3.2
- **Type:** Functional | **P3**
- **Steps:** `GET /search?...&techs=COBOL`.
- **Expected result:** Status 200, `{ devs: [] }`.

## TC-010 — 10km boundary behavior (regression guard)
- **Requirement:** FR-3.3, NFR-2
- **Type:** Regression | **P2**
- **Steps:** Seed a developer computed to be exactly 10.000km away (via Haversine) from the search origin. Run the search.
- **Expected result:** Document actual MongoDB `$maxDistance` inclusive/exclusive behavior; assert it matches. Flag as a defect if it silently diverges from the websocket layer's `< 10` (strict-less-than) comparison — see NFR-2 and BUG-002.
- **Actual result (2026-11-08):** `$maxDistance` is inclusive and measures on a 6378.1 km sphere. Automated in `qa/backend-tests/features/radius.feature`: a dev 9.995 km away is both pushed and found; one 10.005 km away is neither.

## TC-011 — Registration requires a session token; the body username is ignored
- **Requirement:** FR-1.1, US-2, US-3 (Q9)
- **Type:** Functional | **P1**
- **Steps:**
  1. `POST /devs` without an `Authorization` header.
  2. `POST /devs` with an expired token, then with a tampered/foreign-signed/malformed token.
  3. Signed in as `alice`, `POST /devs` with `github_username: "bob"` in the body.
- **Expected result:** 1: 401 `token_missing`, nothing persisted. 2: 401 `token_expired` / `token_invalid`, nothing persisted. 3: 200, the dev created is `alice`; no `bob` record is created or changed.
- **History:** Before auth slice 2 this case was "missing `github_username` is rejected" (BUG-003, fixed with a 400). The username no longer comes from the body, so it is not validated there.
- **Automated:** `registration.feature` (authentication-required and Q9 scenarios).

## TC-012 — Registration does not call GitHub
- **Requirement:** FR-7.2, OI-1, US-3 ("Registration identity comes from the OAuth identity")
- **Type:** Functional | **P1**
- **Steps:** Signed in as `gaearon`, `POST /devs` with valid input while GitHub's `GET /users/:username` is unreachable (strict `nock`).
- **Expected result:** 200, the profile comes from the sign-in snapshot, and no request to `api.github.com/users/*` is made. The backend scenarios' After hook fails any scenario that makes one.
- **History:** Before auth slice 2, registration looked the username up at GitHub, and a missing user or a GitHub failure mapped to 404/503/502 (BUG-004, fixed). That lookup is removed. GitHub failures now only happen during sign-in, where they redirect to the client with `error=sign_in_failed&reason=...` (`auth.feature`).

## TC-013 — Non-numeric latitude/longitude
- **Requirement:** Input validation gap
- **Type:** Functional (currently expected to FAIL) | **P2**
- **Steps:** Signed in, `POST /devs` with `latitude: "not-a-number"`.
- **Expected result (desired):** 400.
- **Actual result:** Likely accepted and stored as `NaN` inside the GeoJSON point, corrupting the 2dsphere index entry. Confirm and file.

## TC-014 (Web) — Geolocation pre-fills coordinates
- **Requirement:** FR-5.1
- **Type:** Functional | **P2**
- **Steps:** Grant browser geolocation permission (mock via Playwright `context.setGeolocation`). Load the app.
- **Expected result:** Latitude/longitude inputs are pre-filled and match the mocked coordinates.

## TC-015 (Web) — Submitting the form updates the list without reload
- **Requirement:** FR-5.2, FR-5.3, US-6
- **Type:** Functional | **P1**
- **Steps:** Sign in with GitHub. Fill techs (the form has no username field) and submit.
- **Expected result:** New `<li class="dev-item">` appears for the signed-in user with correct avatar/name/techs/bio/profile link; no full navigation occurs. Since auth slice 5 the form then switches to update mode ("Atualizar") with the saved techs (it used to reset to empty), see TC-033.

## TC-016 (Web) — Developer list loads on mount
- **Requirement:** FR-5.3
- **Type:** Functional | **P2**
- **Steps:** Seed backend with 2 developers. Load the web app and sign in.
- **Expected result:** Both developers rendered in the list. Signed out, no list is shown.

## TC-023 (Web) — Signed-out view, sign in and sign out
- **Requirement:** US-6
- **Type:** Functional | **P1**
- **Steps:**
  1. Open the app without a session.
  2. Click "Entrar com GitHub" and approve on GitHub.
  3. Reload the page.
  4. Click "Sair", then reload.
- **Expected result:** 1: only the sign-in button; no form or dev list. 2: back on `/` without `code` in the URL; GitHub username and avatar, "Sair", the form (no username field) and the dev list are shown; the PKCE verifier is gone from sessionStorage. 3: still signed in. 4: signed-out view; the token is removed from localStorage and stays signed out after reload.
- **Automated:** `qa/web-tests/features/auth.feature`.

## TC-024 (Web) — Sign-in cancelled, failed, expired or forged
- **Requirement:** US-6
- **Type:** Functional / Edge | **P1**
- **Steps / expected result:**
  - Cancel on GitHub's consent page: signed-out view with "Login cancelado"; clicking "Entrar com GitHub" again works.
  - GitHub fails during sign-in (`sign_in_failed`, `reason=github_unavailable`): "Não foi possível falar com o GitHub, tente novamente".
  - Expired token in localStorage on load, or a request answering 401 `token_expired` during use: signed-out view with "Sessão expirada, entre novamente", token removed. An invalid token: signed-out view, no message.
  - A callback link with a code this browser did not start (no PKCE verifier), or with extra parameters such as `redirect=//evil.example/`: not signed in, generic failure message, and the browser stays on the app's `/`.
- **Automated:** `qa/web-tests/features/auth.feature`, `registration.feature` (expiry during use).

## TC-025 — Concurrent registrations by the same user store one developer
- **Requirement:** FR-1.3, US-3 (QA-AUTH2-1)
- **Type:** Regression / Edge | **P1**
- **Steps:** Signed in as `gaearon`, send 5 `POST /devs` at once (also: same login in two letter cases; and double-click "Salvar" on the web) with a socket watching the area.
- **Expected result:** Every request answers 200 with the same dev; exactly one `gaearon` record exists (unique case-insensitive index + atomic upsert; a lost race answers the existing dev, not a 500); the socket receives exactly one `new-dev`.
- **Automated:** `qa/backend-tests/features/auth-slice2-review.feature`, `registration.feature`, `realtime.feature`; `qa/web-tests/features/auth-review.feature`.

## TC-026 (Web) — Sessions across tabs and odd session answers
- **Requirement:** US-6 (QA-AUTH2-3/4/5)
- **Type:** Edge | **P2**
- **Steps / expected result:**
  - Sign out in a second tab: the first tab shows the signed-out view. Sign in as another account in a second tab: the first tab never registers anyone but the user it shows.
  - Any 401 from `GET /auth/me` or `POST /devs`, whatever its `code`: signed-out view (expired message only for `token_expired`).
  - `GET /auth/me` answers 429: token kept, "Muitas tentativas em pouco tempo, tente novamente mais tarde", "Tentar novamente" and "Sair".
  - A `/auth/callback` link opened while signed in: the stored session stays and is shown; the view always matches what is stored.
- **Automated:** `qa/web-tests/features/auth-review.feature`, `auth.feature`.

## TC-027 — Reads require a session token
- **Requirement:** FR-2.1, FR-3.1, NFR-5, US-5 (Q1)
- **Type:** Security / Regression | **P1**
- **Steps:** `GET /devs` and `GET /search?latitude=-23.5505&longitude=-46.6333&techs=ReactJS` with no token, an expired token, each invalid kind (tampered, foreign-signed, alg-none, malformed, profile-less, forged profile), a token in the query string, and a valid token. Also `GET /search` without token or params, and `GET /devs` from origin `http://localhost:3000` without a token.
- **Expected result:** 401 `{ error, code, details }` with `token_missing` / `token_expired` / `token_invalid` and a `WWW-Authenticate` challenge, no developer in the body; the query-string token counts as missing; `/search` without anything is 401, not 400; the 401 to the web origin still has `Access-Control-Allow-Origin`; a valid token gets 200. `/auth/*` stays public.
- **Automated:** `qa/backend-tests/features/read-auth.feature`, `auth.feature` ("Reads are protected, sign-in is not").

## TC-028 — The socket handshake requires a session token (US-5, Q6)
- **Requirement:** FR-4.1, NFR-4, US-5
- **Type:** Security / Integration | **P1**
- **Steps:** Connect socket.io-client with `auth: { token }` + valid query; then without a token, with an expired one, with each invalid kind, with a valid token only in the query string or only in an `Authorization` header, and without token or params. Then 20 refused handshakes followed by a valid client and a registration. Finally connect validly, move the clock 8 days, register a dev, and reconnect with the same token.
- **Expected result:** The valid client is subscribed and gets `new-dev`. Every other handshake gets `connect_error` with `data.code` `token_missing` / `token_expired` / `token_invalid` (the token is checked before the params), is not connected, is not in the server's subscriptions, gets no pushes, and the refusal carries no token. The server keeps serving. After 8 days the open socket still receives `new-dev` and stays connected, while the reconnect is refused `token_expired`.
- **Automated:** `qa/backend-tests/features/realtime-auth.feature`, `unit/socketHandshake.test.js`; `realtime.feature` (BUG-011, now `subscription_invalid`).

## TC-029 (Web) — Protected list, 401 races and hung session checks
- **Requirement:** FR-5.3, US-6 (QA follow-ups from slice 3)
- **Type:** Edge | **P2**
- **Steps / expected result:**
  - Signed in: `GET /devs` carries `Authorization: Bearer <stored token>` (not in the URL).
  - `GET /devs` answers 401 `token_expired`: signed-out view, "Sessão expirada, entre novamente", token cleared.
  - Another tab stores a new session while this tab's `GET /devs` is in flight, then that request answers 401: the new session is kept and shown (cleared only if the stored token is still the one the request carried).
  - `GET /auth/me` never answers: after the 10 s timeout, "Não foi possível falar com o servidor, tente novamente mais tarde" with "Tentar novamente" and "Sair", token kept; retry signs in.
- **Automated:** `qa/web-tests/features/auth-slice4.feature`; `dev/web/src/services/{session,api}.test.js`.

## TC-030 (Mobile) — Sign in with GitHub, session, sign out (US-7)
- **Requirement:** FR-6.0, US-7
- **Type:** Functional / Security | **P1**
- **Steps / expected result:**
  - Fresh install: "Entrar com GitHub" screen, no map, no search, no location prompt.
  - Tap it, close the auth session: "Login cancelado".
  - Sign in with GitHub: lands on the map with the username and "Sair"; `/search` and the socket carry the token (header / handshake `auth`).
  - Relaunch: map again without signing in; the token is in `expo-secure-store`, not AsyncStorage.
  - Expired or invalid token at launch, on `/search` or at the socket handshake: back to the sign-in screen with "Sessão expirada, entre novamente" (expired) or "Sua sessão não é mais válida, entre novamente", not an empty map.
  - "Sair": sign-in screen, token removed, socket closed; a relaunch stays signed out.
- **Automated:** `dev/tests/mobile/**` (Jest: PKCE, secure storage, error mapping, api/socket wiring, sign-in flow, scheme consistency, `SessionProvider`); Maestro `qa/mobile-tests/maestro/00`, `04` (no backend/GitHub needed), `01`, `02`, `03`, `05` (sign in with a real GitHub test account). Expiry on device is manual (see `qa/mobile-tests/README.md`).

## TC-031 — Update my own profile: PUT /devs/me (US-4, BUG-008)
- **Requirement:** FR-1.7, FR-1.8, FR-4.5, US-4, Q4, Q9
- **Type:** Functional / Security | **P1**
- **Preconditions:** Signed in as `gaearon` (session token), `gaearon` registered with techs `Node.js` in São Paulo.
- **Steps / expected result:**
  - `GET /devs/me`: 200 with the profile. Signed in as a user without one: 404 `{ error, code: "dev_not_found", details }`. No token: 401 `token_missing`.
  - `PUT /devs/me` `{ techs: " Elixir ,, Go ", latitude: -22.9068, longitude: -43.1729 }`: 200 with techs `["Elixir", "Go"]` and `location.coordinates` `[-43.1729, -22.9068]`; `name`/`avatar_url`/`bio` are the sign-in profile; `GET /search` finds it in Rio, not in São Paulo.
  - Missing/invalid `techs`, `latitude` or `longitude` (including a body with only `techs`): 400 `{ error, details }`, same messages as `POST /devs`, nothing changed.
  - A body with `github_username`/`_id` of another dev, `name`, `avatar_url`, `bio`, `location`: ignored; only the signed-in user's profile changes.
  - Signed in as `gaearon`, legacy profile stored as `GAEARON` (no `github_id`): updated and claimed for the account (`github_id` set, same `_id`); since auth slice 6 its `github_username` becomes `gaearon`, the login as GitHub spells it (see TC-034).
  - No profile: 404 `dev_not_found`, nothing created. No/expired token: 401, nothing changed. `PUT /devs/bob`: 404 `not_found`.
  - Socket clients: a client matching the new position and techs gets `dev-updated` with the updated dev and no `new-dev`; clients that only matched the old position or techs get nothing; a 400/404 pushes nothing.
- **Automated:** `qa/backend-tests/features/profile.feature`.

## TC-032 — Delete my own profile: DELETE /devs/me (US-4, Q7)
- **Requirement:** FR-1.9, FR-4.6, US-4
- **Type:** Functional / Security | **P1**
- **Steps / expected result:**
  - `DELETE /devs/me`: 204 with an empty body; the profile is gone from `GET /devs`, `GET /search` and `GET /devs/me` (404); `POST /devs` then registers a new profile with the new techs.
  - Legacy profile in another letter case: deleted. No profile, or a second `DELETE`: 404 `dev_not_found`. No/invalid/expired token: 401, nothing deleted.
  - A socket client matching the deleted dev's last position and techs gets `dev-deleted` with only `{ _id, github_id, github_username }`; others get nothing.
  - 6 `PUT`s racing one `DELETE`: the delete answers 204, each update 200 or 404 `dev_not_found`, never 500, and the profile stays deleted. An update applied just after the delete: 404, not resurrected.
  - Since the slice 5 review: a slow `PUT` followed by a `DELETE` announces `dev-updated` before `dev-deleted`, and two `PUT`s are announced in the order applied; `PUT`/`DELETE` over `PROFILE_RATE_LIMIT_MAX` for one GitHub account (per login before slice 6) answer 429 `rate_limited` (other accounts unaffected); 31 techs, or a tech over 50 characters, answer 400 on `POST /devs` and `PUT /devs/me`.
- **Automated:** `qa/backend-tests/features/profile.feature`, `qa/backend-tests/features/auth-slice5-review.feature` (radius edge); `unit/keyedQueue.test.js`, `unit/validateDevInputLimits.test.js`.

## TC-033 (Web) — Update and delete my profile (US-6 "Already registered")
- **Requirement:** FR-5.4, US-6
- **Type:** Functional | **P1**
- **Steps / expected result:**
  - Signed in with a profile (also a legacy one in another letter case): the form shows the saved techs ("ReactJS, Redux") and the saved coordinates even when the browser reports another position; "Atualizar" and "Excluir meu perfil", no "Salvar".
  - Change techs/location and click "Atualizar": "Perfil atualizado", the list entry shows the new techs, the backend has them, a reload still shows them. A 400 shows the error and keeps the input. A double-click sends one `PUT` (buttons disabled while in flight).
  - "Excluir meu perfil": an in-page confirmation ("Confirmar exclusão" / "Cancelar"), never a native dialog. "Cancelar" keeps the profile. "Confirmar exclusão": "Perfil excluído", registration form ("Salvar", empty techs), the entry leaves the list, the backend no longer has it; registering again works.
  - Profile deleted on another device, then "Atualizar": "Seu perfil não existe mais, cadastre-se novamente" and the registration form.
  - Since the slice 5 review: a 404 that is not `dev_not_found` on update or delete shows the error and keeps the update form (QA-AUTH5-1); a stored coordinate like 1e-7 is prefilled as "0.0000001" and an unchanged "Atualizar" succeeds (QA-AUTH5-2); after `dev_not_found` on update the typed values stay in the registration form; "Salvar" answered with an existing profile shows "Você já tinha um perfil cadastrado (...)" and keeps the typed values in the update form; a profile re-created elsewhere is listed once.
- **Automated:** `qa/web-tests/features/profile.feature`, `qa/web-tests/features/auth-slice5-review.feature`, `qa/web-tests/features/auth-slice6.feature`; `dev/web/src/components/DevForm/DevForm.test.jsx`, `dev/web/src/services/coordinates.test.js`, `dev/web/src/services/devList.test.js` (list entries matched by `_id`, then `github_id`, then login for legacy entries).

## TC-034 — Profiles belong to a GitHub account id; legacy profiles (US-8, Q5, Q10)
- **Requirement:** FR-7.1, FR-7.3, FR-1.3, FR-1.8, FR-1.9, US-8, Q10
- **Type:** Functional / Security | **P1**
- **Preconditions:** Legacy profiles are documents without `github_id` (as stored before sign-in existed). Accounts are told apart by their GitHub id (fixtures: `gaearon` 810438, explicit ids 501/502 for the rename case).
- **Steps / expected result:**
  - Legacy `alice`/`ALICE`, signed in as `alice`/`Alice`: the first `PUT`, `POST` or `DELETE` claims it (`github_id` set, same `_id`; `POST` keeps techs, location, name, bio). `GET /devs/me` returns it but writes nothing. It is listed in `GET /devs` and found by `GET /search` for any signed-in user.
  - Deploy: legacy documents inserted without the new indexes; building the indexes at startup leaves every document byte-for-byte unchanged; `github_id_unique` is unique with `partialFilterExpression: { github_id: { $exists: true } }`; `github_username_unique_ci` still exists.
  - Two accounts (501 `alice`, 502 `ALICE`) writing to legacy `alice` at the same time: exactly one claims it; the other gets 404 `dev_not_found` (`PUT`/`DELETE`) or 409 `github_username_conflict` (`POST`); never 500.
  - Renamed login: dev `alice` owned by 501; 502 signs in as `alice` through GitHub: 501's dev is **displaced** (login `_stale_<_id>`, `github_username_stale: true`, every other field byte-for-byte unchanged, not deleted, still listed, `dev-updated` pushed); `GET`/`PUT`/`DELETE /devs/me` 404 for 502; `POST /devs` registers 502 as `alice`. The newest GitHub read wins on writes too (QA-AUTH6-4): a `POST /devs` (also without a displacing sign-in) or a `PUT /devs/me` whose session read is newer than the holder's state displaces it; if 501's two-day-old `alice` session registers or claims `alice` after 502 signed in, 502's registration still succeeds and displaces it. A session whose read is older than the holder's confirmed login never takes it: `POST /devs` 409 `github_username_conflict` (body names only the login, holder unchanged byte for byte), `PUT` keeps its own stored login.
  - 501 signs in as `alice2`: the dev's login becomes `alice2` at sign-in (`dev-updated` pushed), same `_id`, stale flag cleared; 502 can then register `alice`. A `PUT` by 501 as `alice2` also refreshes it. A token of 501 read 1-2 days before (login `alice`) can still update the dev but never sets the login back (also after a displacement, and for a claimed legacy dev, QA-AUTH6-2). A sign-in that read GitHub before another sign-in of the same account but redeemed its code later never sets the older login (QA-AUTH6-3). A sign-in whose read is older than the holder's confirmed login displaces nothing.
  - Logins stay unique (QA-AUTH6-1): two accounts that swapped logins, and three accounts that rotated them, converge once each signs in, in any order, also when two sign-ins run at the same time (both accounts locked in sorted order, no deadlock). A legacy dev showing a login whose holder already owns a dev is displaced at that holder's sign-in (not deleted, no longer claimable by login); a legacy dev its signer can still claim is not touched. Legacy devs stored with `github_id: null` are claimed like ones without the field (no 500), and several coexist under the unique index.
  - Session tokens: `sub` is the GitHub id as a string, `login` and `login_read_at` (GitHub read time, ms, not after `iat`) are claims; `POST /auth/token` and `GET /auth/me` return `github_id`. Tokens without an id (subject = login, as before slice 6), without a `login` claim, with a non-canonical id, without `login_read_at` or with one after `iat`: 401 `token_invalid` on every protected route and refused at the socket handshake. A server clock that steps back by 1.5 s between the callback and `POST /auth/token`: the sign-in still succeeds (read time clamped to the issue second, QA-AUTH6-5). A displaced dev whose name was its old login gets no name (clients show "Dev sem nome"), and its owner's next sign-in gives it the new login as name. GitHub `GET /user` without a valid `id` (missing, null, a string, 0, negative, fractional, above 2^53, boolean): `sign_in_failed` with `reason=github_user_invalid`, no sign-in code.
  - Clients: a stored pre-slice-6 token shows the web signed-out view (no message) and the mobile sign-in screen ("Sua sessão não é mais válida, entre novamente"); signing in again works. Lists and markers match by `_id`, then `github_id`, so two accounts showing the same login are never merged. A displaced dev shows its name and "Perfil do GitHub indisponível", with no GitHub link on the web, a callout that does not open the Profile screen on mobile, and a Profile screen that never opens a WebView for a placeholder.
- **Automated:** `qa/backend-tests/features/legacy-profiles.feature`, `auth-slice6-review.feature` and `auth-slice6-recheck.feature` (QA), `realtime-auth.feature` (old tokens at the handshake), `registration.feature`/`profile.feature` (legacy letter case); `unit/{sessionToken,githubId,requireAuth,socketHandshake,keyedQueue}.test.js`; `qa/web-tests/features/auth-slice6.feature`; `dev/web/src/services/devList.test.js`, `dev/web/src/components/DevItem/DevItem.test.jsx`; `dev/tests/mobile/{SessionContext,services/devList,pages/Main,pages/Profile}.test.js`.

## TC-035 — Operator tool for legacy and displaced profiles (spec 04, option A)
- **Requirement:** FR-7.4, US-8
- **Type:** Functional / Security / Concurrency | **P1**
- **Preconditions:** Legacy profiles seeded as the pre-auth backend stored them (no `github_id`, avatar from GitHub's `/users/<login>`); displaced ones as `displace()` leaves them. The tool runs in-process against the suite's MongoDB, or as `node scripts/legacy-devs.js` with `MONGO_URI` in its environment.
- **Steps / expected result:**
  - `list` (`--json`): every legacy dev with login, status (legacy/displaced), name, coordinates, techs, avatar_url, avatar id (number, `unparseable` or `none`), `owner_has_profile` with that profile's `_id`, `duplicate_avatar_id` with the others' `_id`s; summary by status, avatar id result and avatar host. Devs with a `github_id` are never listed and their avatar is never evidence. Nothing written, exit 0; "No legacy developers" when there are none.
  - `assign <_id> --github-id N` / `--from-avatar`: dry run without `--apply`; with it only `github_id` is set (everything else byte for byte, also a `_stale_` login); the owner's next sign-in shows their current login, stale flag cleared, same `_id`/techs/location, one dev for the account. Refused (exit 1, nothing written): account already has a profile (message names the `merge` command), target already owned, avatar id mismatch or no avatar evidence without `--force` (`--force` proceeds and says FORCED), `--from-avatar` without evidence or with a duplicate avatar id, missing `github_id_unique` index. Invalid id or `_id`: exit 2.
  - `merge <legacy _id> --into <profile _id>`: dry run without `--apply`; with it the legacy dev is deleted, the profile is byte for byte unchanged, the full deleted document is printed as canonical Extended JSON, and the dev leaves `GET /devs` and `GET /search`. `restore <file> --apply` puts it back as a displaced dev (login `_stale_<_id>`, stale flag, a name that was only the login cleared, original login printed), never claimable by login; refused if the `_id` exists, the record has a `github_id`, does not match the Dev schema or has a future `github_username_seen_at` (file checked before connecting). Refused: a target whose `github_id` is not a positive integer, even with `--force` (QA-LM-3). Refused: profile without `github_id`, legacy dev with one, same dev, unknown `_id`, avatar id mismatch or none without `--force`.
  - Races: the API claims, displaces or deletes the dev between the tool's read and its write: "changed since read", exit 1, the tool writes nothing. The account registers in between: the unique index refuses, reported as "already has a profile". Two concurrent assigns: exactly one wins.
  - No Socket.io event (a connected watcher gets none); the help says clients see changes on their next search, reload or reconnect. No request, query, header, body or handshake field (`github_id`, `_id`, `avatar_url`, `github_username`, `profile`) changes a legacy dev; no route for the feature exists. The script names the database before any change, takes no connection string as an option, and never prints the credentials or query options of `MONGO_URI` (also when authentication fails, exit 3).
- **Automated:** `qa/backend-tests/features/legacy-merge.feature`; `unit/{githubAvatarId,legacyDevsCli}.test.js`; QA review `legacy-merge-review.feature` (QA-LM-1 raw `_id` in the text listing, QA-LM-2 avatar host counts for `constructor`/`__proto__`, QA-LM-3 merge into a profile whose `github_id` no account can own; plus guards for restore's legacy and index checks, the merge warning when the profile is deleted meanwhile, the AC-10 dry run, the command line building no index, and escaping in every command's output).

## TC-036 — Claim guard: a legacy profile whose avatar names another account (spec 05, B1)
- **Requirement:** FR-7.3, FR-7.4, US-8, Q5
- **Type:** Functional / Security / Concurrency | **P1**
- **Preconditions:** Legacy profile "alice" (no `github_id`, missing or null) stored as the pre-auth backend did, with `avatar_url` `https://avatars.githubusercontent.com/u/<M>?v=4`; account 222 holds "alice" with a session read newer than the profile's login state.
- **Steps / expected result:**
  - M = 111 (guarded): `POST /devs` 200 with a new `_id`, `github_id` 222, login "alice"; the legacy profile is displaced (`_stale_<_id>`, stale flag, a name that was only the login cleared, everything else unchanged, never deleted), one `dev-updated` for it and one `new-dev`. `PUT`/`DELETE`/`GET /devs/me`: 404 `dev_not_found`, nothing written, no `dev-deleted`; the answer never shows the profile's `_id` or avatar. One warn line per refused claim or guarded displacement with the `_id`, login, 222 and 111; no token, avatar URL, name, bio, coordinates or body in any log line; `GET` logs nothing.
  - M = 222, an unparseable avatar (Gravatar, `/in/<id>`, extra query parameters, leading zero, above 2^53), empty, null, missing, or a hand-edited non-string: claimed exactly as before (same `_id`, data kept). Login in any letter case for both.
  - Sign-in as "alice" by 222: displaces a guarded profile (`dev-updated`), creates and claims nothing; with M = 222 or no evidence nothing is written. An account that owns a profile displaces the legacy holder whatever its avatar. An owned profile's avatar is never evidence. A guarded profile with a login state at least as recent: `POST` 409 `github_username_conflict`, `PUT`/`DELETE` 404, nothing written.
  - Races: the owner 111 claims while 222 registers (no 5xx, 222 gets "alice", the profile ends displaced and never 222's); 111's claim just before 222's displacement (displaced as 111's); 222's displacement just before 111's claim (404); a double `POST` (one displacement, one `new-dev`, same dev); the avatar changes to 111 between the guard's read and the claim (the claim misses, the retry refuses it: `PUT` 404, `POST` displaces and registers).
  - CLI `list`: `claimable_by` is the avatar id, `login` without evidence, `none` when the login is no GitHub login (displaced); it agrees with what the API does, also for a hand-edited Binary or `{ _id: <url> }` avatar and a stale flag on a real login (QA-CG-1, QA-CG-4); nothing written.
  - QA review (`claim-guard-review.feature`): a hand-edited non-string avatar is never a 500 (QA-CG-1); a stale session of another account that displaces and registers in between does not exhaust the newest holder's registration, also for an owned holder (QA-CG-2); the log names a hand-edited string `_id` (QA-CG-3).
  - Web: signed in as "alice" (222), the form is empty with "Salvar"; registering lists both profiles, the old one without a GitHub link ("Perfil do GitHub indisponível").
- **Automated:** `qa/backend-tests/features/claim-guard.feature`, `qa/web-tests/features/claim-guard.feature`; the updated races in `legacy-merge.feature`; parser table in `unit/githubAvatarId.test.js`.

## TC-037 — A profile write that gives up after concurrent changes answers 503 profile_busy
- **Requirement:** FR-1.3, FR-1.8, FR-1.9, FR-5, FR-6
- **Type:** Functional / Concurrency / Error handling | **P2**
- **Preconditions:** The ownership service's retries are exhausted deterministically: every conditional claim of a legacy profile misses (legacy "alice" without an avatar, signed in as "alice"/222), or every displacement of the login's holder misses ("alice" owned by 111 and "alice-old" owned by 222, both with an older login state, signed in as "alice"/222).
- **Steps / expected result:**
  - Claim exhausted: `POST /devs`, `PUT /devs/me`, `DELETE /devs/me` each answer 503 `{ error: "Profile is busy", code: "profile_busy", details: ["Too many concurrent changes to this profile; try again"] }`, JSON, header `Retry-After: 1`; the legacy profile is still legacy with its login; account 222 has no profile. The log has exactly one warn line `Gave up on <METHOD> <path>: profile_busy (503)` and no error line (no stack).
  - `GET /devs/me` under the same conditions: 200 with the legacy profile (a read never claims, so never gives up).
  - Login exhausted: `POST /devs` and `PUT /devs/me` answer the same 503; both profiles keep their logins and 222's techs are unchanged; same single warn line. An endless stream of older holders gives up after at most nine displacements with the same 503 (`claim-guard-review.feature`).
  - Sign-in under login exhaustion: still succeeds (token issued, `GET /auth/me` 200); one "Could not refresh the developer login at sign-in" line; nothing changed.
  - Error handler (unit): only a `ProfileBusyError` becomes 503 `profile_busy` with `Retry-After`; a plain `Error` with `status` 503, with `code: 'profile_busy'`, or named `ProfileBusyError` stays 500 `internal_error`, logged as an error, without `Retry-After`.
  - Web: a failed save or delete answered 503 `profile_busy` shows "Perfil ocupado, tente novamente." (not the backend text) and never ends the session; any other failure shows the backend's `error: details` as before.
  - Mobile: a request answered 503 `profile_busy` (the app makes no profile writes today; the search is the request that shows API errors) shows "Perfil ocupado, tente novamente." instead of its own failure message, and is not an auth failure.
  - QA review (`profile-busy-review.feature`, backend and web): after a 503 nothing stays queued and the next write of the account (and of the login holder's account) succeeds; 6 concurrent writes that all give up are each 503 with `Retry-After: 1`; a write that gives up pushes no `new-dev`/`dev-updated`/`dev-deleted`; a 500 or a 200 carries no `Retry-After`; a legacy profile whose hand-edited `_id` or `github_id` Mongoose cannot read is never answered "busy, try again" forever (QA-PB-1); web keeps the typed values, the session and the profile on a 503 save/delete/registration, closes the delete confirmation, and shows any other 503's own text. Re-check of the QA-PB-1 fix: a github_id naming another account as a numeric string or Decimal128 is never taken over by login (QA-PB-3); a dev changed and changed back around a claim is still claimed (no false 500); a driver-path write stores the same field types as the model path (QA-PB-7); GET /devs keeps a hand-edited string `_id` (QA-PB-4); the operator CLI lists what the API treats as legacy (QA-PB-5); two string `_id`s differing only in case can both be displaced (QA-PB-6). Final re-check (`utils/githubId.js` storedGithubId): every owned form ("222", Decimal128 2.22E+2/222.000, Long, Double) is the account's (read, updated, string/Decimal128 normalized to Int32) and never taken over by login; every legacy form ("0222", "222 x", -5, 1.5, Infinity, true, a document, Decimal128 222.5/0) is claimed by the login's holder with the claim guard first; the CLI lists exactly the legacy forms and its claimable_by agrees with the API; GET /devs and GET /search answer normal developers byte for byte as `Dev.find()` did; a string `_id` with control characters gets a printable `_stale_s_<hex>` placeholder.
  - QA-PB-1 fix (`profile-busy.feature`): conditional writes match the stored `_id`/`github_id`. A legacy profile with the hand-edited string `_id` "legacy-alice-1" is claimed by `PUT`, updated again, read by `GET /devs/me` (responses carry `_id` "legacy-alice-1"), and deleted (204, `dev-deleted` with that `_id`). A legacy profile with the hand-edited `github_id` "not-a-number", "" or "0" is claimed and stores 222, then deleted. A holder whose `github_username_seen_at` is the string "garbage" (no "older than" filter matches it): `POST`/`PUT` answer 500 `internal_error` without `Retry-After`, one error line "Developer <_id> cannot be displaced", nothing changed; sign-in still succeeds with the same error line.
  - QA-PB-3 to QA-PB-6 fixes (`profile-busy.feature`, `unit/{storedOwnership,githubAvatarId}.test.js`): one ownership rule for a stored `github_id` (`storedGithubId`, API and CLI): any numeric BSON type or the canonical string "222" is account 222's; missing, null, "", "0222", "not-a-number", 0, negatives, non-integers are legacy. Account 222 reads, updates and deletes its profile stored as String, Decimal128, Int32, Long or Double; after its update a String or Decimal128 is stored as Int32 222 (Int32, Long, Double stay as they are). `GET /search` answers a hand-edited string `_id` as stored. Placeholders: `_stale_<24 hex>` for ObjectIds, `_stale_s_<hex>`/`_stale_x_<hex>` otherwise, distinct case-insensitively and printable.
- **Automated:** `qa/backend-tests/features/profile-busy.feature`, `profile-busy-review.feature` (QA), `claim-guard-review.feature` (endless stream); `qa/web-tests/features/profile-busy-review.feature` (QA); `qa/backend-tests/unit/{errorHandler,storedOwnership,githubAvatarId}.test.js`; `dev/web/src/services/{requestErrors,api}.test.js`; `dev/tests/mobile/{services/authErrors,pages/Main}.test.js`.

## TC-038 — What two backend instances share and keep to themselves (multi-instance PR0, PR1)
- **Requirement:** FR-4.2, FR-4.3 (connections and pushes per instance), US-1 (sign-in flow and its rate limits, `dev/docs/03-auth-spec.md`), US-4 write ordering (per-account queue). PR0 was a refactor that pinned the behaviour of the time (nothing shared); PR1 shares the sign-in state, codes and rate limits (TC-039).
- **Type:** Integration / Regression | **P2**
- **Preconditions:** Two backend instances in one test process, "A" (the scenario's own) and "B" (`support/testApp.js` `startTestInstance`), both on 127.0.0.1, sharing the database and the GitHub mock; each has its own server context (`dev/backend/src/serverContext.js`).
- **Steps / expected result:**
  - OAuth state (inverted by PR1): a state from `GET /auth/github` on A is accepted at B's callback (302 to the client with a one-time code), and then 400 `state_invalid` at A's.
  - One-time code (inverted by PR1): a code issued by A is redeemed on B (200, session token for the user), and then 400 `code_invalid` on A.
  - Rate limits (inverted by PR1): with a sign-in limit of 2, two starts on A then one on B is 429 `rate_limited`.
  - Sockets (inverted by PR2): a watcher on each instance; each instance lists exactly its own socket, before and after a registration on A, which pushes `new-dev` to A's watcher and, through the push bus, to B's (TC-040).
  - Write lock (inverted by PR3): A's `DELETE /devs/me` held at the database leaves 1 account queued on A and 0 on B, and A holds the account's lease; the same account's `DELETE` on B is still waiting after 500 ms (queued on B, no lease); released, A's answers 204, then B's 404 `dev_not_found`; both queues are empty and no lease is stored (TC-041).
  - Later phases invert these on purpose: PR1 (state, codes, rate limits in MongoDB) inverted the first three, PR2 (cross-instance push) the push to B's watcher, PR3 (per-account lease lock) makes B's delete wait for A's.
- **Automated:** `qa/backend-tests/features/multi-instance.feature` (`@multi-instance @regression`, 5 scenarios).

## TC-041 — One account's writes are serialized across instances (multi-instance PR3)
- **Requirement:** US-4 write ordering (QA-AUTH5 hardening 1: one account's database writes and their live events in one order), US-8 / Q10 displacements, FR-4 live pushes. Design in `dev/docs/00-architecture.md` "Account leases".
- **Type:** Integration / Regression | **P1** (P2/P3 for lifecycle and hand-edited data)
- **Preconditions:** As TC-038; scenarios that need short lease times build "A" and "B" with `startTestInstance(world, { accountLeases: { leaseMs, renewMs, acquireTimeoutMs } })` (or `publishWaitMs`). Leases (`account_leases`) are emptied before every scenario.
- **Steps / expected result:**
  - Different accounts: while gaearon's delete is held on A, alice's update and delete on B answer 200 / 204 within 1 s.
  - Busy: a lease held elsewhere for 60 s, a wait of 300 ms: `PUT` on A, `DELETE` and `POST` on B answer 503 `profile_busy` with `Retry-After: 1`; the lease still has the other owner; neither instance lists a lease. Sign-in meanwhile still answers 200 with a token (one "Could not refresh the developer login at sign-in" line).
  - MongoDB error on acquire: 500 `internal_error`, no `Retry-After`, tried once, the log names `account_leases acquire failed` and neither the key nor the account id; no lease left; the next update answers 200. Sign-in with a failing acquire still answers 200 (one log line).
  - Takeover: a lease expired 1 s ago (crashed holder), a lease valid for 30 s after "31 seconds pass" (expiry by MongoDB's clock, aged by `ageSharedState`), and a hand-edited lease whose `expiresAt` is a BSON Timestamp or a string are taken over (200; no lease left).
  - Renew: lease 600 ms renewed every 100 ms; a delete held on A for 1.5 s keeps one owner and an expiry ahead of MongoDB's now, renewed; B's delete keeps waiting, then answers 404 after A's 204.
  - Lost lease: another owner takes over A's lease while A's delete is held: one warning "lost the lease of github_id", A's delete still answers 204, the lease still belongs to the other owner, no log line holds the dev's data or a token.
  - Displacement across instances: B holds alice-old's update at the database; alice's registration on A (whose login alice-old's dev shows, older read) is still waiting after 500 ms, then both answer 200, alice shows "alice" and alice-old's dev is displaced (`_stale_`).
  - Login swap on two instances at once (each needs both accounts' leases; the first two leases taken wait 300 ms for each other): both updates answer 200 within 4 s, no lease left (with leases taken "own key first" they deadlock until 503).
  - Event order: with A's bus write delayed 500 ms, a `PUT` on A then a `DELETE` on B reach a watcher on a third instance C as `new-dev, dev-updated, dev-deleted`. With a 3 s bus write and a publish wait of 200 ms the update answers within 500 ms, then one "were not on the bus after 200 ms" line is logged and the lease is released.
  - Close: closing A while it holds a lease leaves no lease (none listed, none stored), A refuses new leases (`ProfileBusyError`), B's delete answers 204. `unit/accountLeasesClose.test.js`: after `context.close()` no lease and no timer is left and the process exits on its own.
  - Stored shape: `_id` (`github_id:<id>`), `owner` (32 hex characters, null once released) and `expiresAt` (at most 15 s after MongoDB's now even with the instance clock 1 h ahead), plus optionally `lastEvent` `{ origin, id, at }` (the watermark) and `waiter`/`waiterAt`; nothing else; TTL index on `expiresAt`. "No account lease should be stored" means none is held (a released lease stays, free, as the watermark).
  - QA review (QA-MI3-1..6, `mi-pr3-review.feature`): a watcher on B gets `new-dev, dev-updated, dev-deleted` when A's update reaches B's tailer late and B deletes meanwhile (watermark fence); 4 updates queued behind a busy lease (500 ms budget) all answer 503 within 1.2 s, and a sign-in queued behind 2 of them answers 200 within 1.2 s (budget from arrival); a lease dated 1 h past a lease length (mongod clock step back) or hand-edited to 2999 blocks for one lease length at most (clamp); with a 3 s bus write an update answers within 500 ms (answer before release); B's update arriving during a stream of A's updates every 120 ms (150 ms writes) answers 200 within 1.5 s (waiter reservation); a sign-in with the lease held elsewhere answers within 2 s (1 s refresh budget). Re-check at 687e6d5 (QA-MI3-7..9): with a 3 s bus write, 2 concurrent updates of one account on one instance both answer 200 within 800 ms (lease carried over); with B's tailer held 2.5 s (past the 2 s watermark wait), B's watcher never gets `dev-updated` after `dev-deleted` (the late event is superseded); a free lease whose waiter registration is dated 1 h ahead of MongoDB's clock or hand-edited to 2999 is taken (200).
  - Unit (`unit/accountLeases.test.js`, an in-memory collection; `unit/keyedQueue.test.js`): option checks, bounded wait with backoff, release by owner, sorted multi-key order and release of the first key on a timeout of the second, E11000 is contention, a driver error is a `SharedStateError` without key, release/renew/max-hold/lost/publish-wait log lines (account id only), publishes awaited also when the task fails, `close()` bounded and idempotent; the queue runs every task under `hold` with sorted keys and a failing `hold` rejects only its caller.
- **Automated:** `qa/backend-tests/features/account-lease.feature` (`@multi-instance`, 17 scenarios), QA's `mi-pr3-review.feature` (`@mi-pr3-review`, 12 scenarios), the inverted queue scenario of `multi-instance.feature`, `unit/accountLeases.test.js` (watermark fence, budget from arrival, answer before release, carry-over, superseded accounts), `unit/accountLeasesClose.test.js`, `unit/keyedQueue.test.js`.

## TC-040 — Live pushes reach the sockets of every instance (multi-instance PR2)
- **Requirement:** FR-4.2, FR-4.3 (live pushes to nearby, tech-matching subscribers), US-4 write ordering, Q4 (dev-updated follows the new position and techs). Bus design in `dev/docs/00-architecture.md` "Live push bus".
- **Type:** Integration / Regression | **P1** (P2 for failure handling)
- **Preconditions:** As TC-038 (instances "A" and "B", more started with `startTestInstance`). The bus is the capped collection `dev_events`, never emptied between scenarios; scratch bus collections (`dev_events_not_capped`, `dev_events_tiny`) are dropped after their scenario.
- **Steps / expected result:**
  - `dev-updated` from A reaches B's watcher at the new position and techs, not B's watcher that only matched the old ones; `dev-deleted` from A reaches B's watcher at the last position, nothing reaches B's watcher 360 km away; remote watchers far away or watching other techs get nothing.
  - Payload identity: a watcher on A and one on B receive the same events with byte-identical JSON payloads, for a normal dev and for a hand-edited dev with a string `_id` (both get that `_id`).
  - Order: with A's first bus write delayed 300 ms, register, update and delete on A arrive on B as `new-dev, dev-updated, dev-deleted`.
  - No replay: an instance started after A's `new-dev` was on the bus gets nothing within 1 s, then A's next `dev-updated` only.
  - A failed bus write: the registration still answers 200, A's watcher gets `new-dev`, B's nothing; exactly one warning `could not publish 1 event(s)`, no log line holds the dev's data or a token; the next event reaches B.
  - A pre-existing non-capped bus collection: the instance logs one error naming it, runs local-only (bus state `disabled`), its own watcher still gets its pushes, the collection is untouched (not capped, same documents).
  - Close: each instance has one tailing cursor on the database (`$currentOp`, matched by its origin); after closing B, B's bus is stopped and has none, A's still works.
  - Cursor killed on the database (`killCursors`) after a delivered event: one warning, re-opened, and B gets exactly `new-dev, dev-updated` (nothing lost, nothing repeated by the re-open overlap). The bus collection dropped under A and B: created capped again, both re-open a cursor that stays open, the next event reaches B. Cursor opens failing with a network error: 2 to 6 attempts in 1.5 s (backoff, no spin), and the event published meanwhile arrives once opening works again.
  - Fell behind (a 3-document capped bus, C holding its delivery while D writes 5 updates): a `fell behind` warning, C re-opens at the latest point and gets the next event; it received exactly `new-dev, dev-updated` (nothing replayed from the lost window).
  - Mobile: the socket is created with `transports: ['websocket']` (`dev/tests/mobile/services/socket.test.js`).
  - QA review (QA-MI2-1..6, `mi-pr2-review.feature`, `unit/devEventBusClose.test.js`): a WebSocket-only native client sending the backend's own origin (as React Native does) is accepted, and so is the pre-PR2 polling-then-upgrade client; a bus document whose `_id` cannot be turned into a string, a burst of 200 malformed documents (at most 10 log lines), an event dated an hour ahead followed by a re-open, and a drop just before a bus write (the collection is created capped again, no "disabled") do not stop later deliveries; `stop()` settles within 2 s (+1 s slack) with MongoDB up and unreachable.
  - Fix follow-ups (`push-bus.feature`, `cors.feature`, `unit/cors.test.js`): an event committed late with a `ts` 3 s older than the newest is still delivered after a re-open (5 s overlap); after an event dated in the future, an event published while the cursor is down still arrives and no "clock went back" is logged; an event whose push throws is skipped (one line), later ones arrive, the cursor stays open. The Socket.io origin check accepts the backend's own origin only by Host (or the first X-Forwarded-Host with `TRUST_PROXY`), refuses another port, a foreign origin on polling and on WebSocket, and X-Forwarded-Host without `TRUST_PROXY`.
  - QA re-check (QA-MI2-7, QA-MI2-8, `mi-pr2-recheck.feature`): an instance started after bus events dated 30 min ahead (a mongod clock step back) replays none of them; such an event is not delivered again by a later re-open; after 20001 recent events a re-open delivers none twice. `cors.feature`: X-Forwarded-Host from a peer `TRUST_PROXY` does not trust is ignored.
- **Automated:** `qa/backend-tests/features/push-bus.feature` (`@multi-instance @push-bus`, 17 scenarios), QA's `mi-pr2-review.feature` (`@mi-pr2-review`, 6 scenarios) and `mi-pr2-recheck.feature` (`@mi-pr2-recheck`, 3 scenarios), `cors.feature` (5 own-origin scenarios), `unit/cors.test.js`, `unit/devEventBusClose.test.js`, plus the inverted socket scenario of `multi-instance.feature`.

## TC-039 — Sign-in state, one-time codes and rate limits are shared by every instance (multi-instance PR1)
- **Requirement:** US-1 (sign-in, rate limits) and the auth spec's security criteria (`dev/docs/03-auth-spec.md`: single-use `state`, short-lived one-time code, rate-limited auth endpoints, no secrets in logs), US-4 (profile change rate limit per account). PO acceptance criteria AC-1.1 to AC-1.7 and AC-2.1 to AC-2.3 of multi-instance PR1.
- **Type:** Integration / Security / Regression | **P1** (P2 for the store-level checks)
- **Preconditions:** As TC-038: instances "A" and "B" in one process, sharing the MongoMemoryServer and the GitHub mock. `auth_one_time` and `rate_limits` empty (hooks.js empties every collection before each scenario).
- **Steps / expected result:**
  - AC-1.1: start on A, callback on B with that state: 302 to the client with a one-time code (not `state_invalid`).
  - AC-1.2: code from A's callback redeemed on B: 200 with a session token, which works on A's `GET /auth/me`. A full start-on-A, callback-on-B, redeem-on-B sign-in leaves no stored state or code.
  - AC-1.3: single use across instances: after a use on one instance the other answers `state_invalid` / `code_invalid` (TC-038); 3 concurrent callbacks per instance with one state give exactly one 302 with a code and five 400 `state_invalid`; 3 concurrent redemptions per instance give exactly one 200 and five 400 `code_invalid`.
  - AC-1.4: a wrong verifier on B is 400 `code_verifier_invalid` and deletes the stored code; the right verifier on A then gets 400 `code_invalid`.
  - AC-1.5: with MongoDB's TTL monitor off, a state / code whose stored `expiresAt` is set 1 s in the past is still stored, is rejected on the other instance (`state_invalid` / `code_invalid`, no token), and is then gone. Lifetimes by MongoDB's clock: a stored code expires 60 s and a state 600 s after issue (within 5 s), also when the instance's clock is 5 minutes behind. The single-instance boundaries (accepted at 590 s / 55 s, rejected at 601 s / 61 s, `auth.feature`, `auth-review.feature`) still hold: `N seconds pass` moves both the instance clock and the stored expiries.
  - AC-1.6: with one stored state and one stored code: each is stored under the sha256 of its raw value; no stored key or string contains a raw state, code, PKCE verifier or GitHub access token (nor any `gho_` value); the code's payload is exactly `codeChallenge, githubId, githubUsername, loginReadAt, profile { avatar_url, bio, name }`; `auth_one_time` has a TTL index `{ expiresAt: 1 }` and `rate_limits` `{ resetTime: 1 }`, both `expireAfterSeconds: 0`.
  - AC-1.7: a captured log (console log/info/warn/error/debug) over cross-instance sign-ins with a wrong verifier, a full sign-in, an expired state and a failing store contains no state, code, verifier, session token, GitHub access token, nor the sha256 of any of them.
  - Fail closed: a sign-in store failure at consume, and a rate-limit store failure at increment (driver messages that quote the key), answer 500 `internal_error` JSON; the log has one `... failed` line naming the operation and no key (neither the stored id nor the client IP).
  - AC-2.1: with `AUTH_RATE_LIMIT_MAX=3`, 2 starts on A and 1 on B are 302, a 4th on B is 429 with the same body as before (`{ error: "Too many requests, try again later", code: "rate_limited", details: ["At most 3 sign-in requests per 15 minutes"] }`), `RateLimit-Policy: 3;w=900`, `RateLimit: limit=3, remaining=0, reset=<1..900>`, `Retry-After` 1..900, no `X-RateLimit-*`; the stored `sign_in:` counter is 4. Start, callback (on A) and token exchange (on B) count together. Session checks (`AUTH_SESSION_RATE_LIMIT_MAX=2`): A, B, then A is 429.
  - AC-2.2: with `PROFILE_RATE_LIMIT_MAX=2`, PUT on A and PUT on B are 200, DELETE on A is 429 (`profile changes`); another account's PUT on B and DELETE on A are 200 and 204.
  - AC-2.3: after a 429, `901 seconds pass` (the stored window moves back too): a start on B is 302 with the stored counter at 1, one more on A is 302, the next 429. `rateLimits.reset()` on B clears every counter (none stored), so A's exhausted sign-in and session limits start again.
  - QA review (QA-MI1-1, QA-MI1-2, `mi-pr1-review.feature`): a one-time code store failure at the callback, after the state was spent, still redirects 302 to the client with `error=sign_in_failed` and a reason (`sign_in_unavailable`), no code, the state gone and nothing stored, and logs no state, verifier or GitHub token; the web app shows the generic "Não foi possível entrar com o GitHub, tente novamente" for `reason=sign_in_unavailable` (`qa/web-tests/features/auth.feature`, forged-callback outline). The 429 `RateLimit` reset and `Retry-After` count the shared window down by MongoDB's clock: about 900 s with an instance clock 300 s behind or 1000 s ahead of MongoDB's, and about 300 s after `600 seconds pass` in a 900 s window.
  - Store level (`shared-stores.feature`): rate-limit store `get`/`increment`/`decrement` (never below 0, no change in a finished window)/`resetKey`/`resetAll` (only its own prefix, matched literally, e.g. `a.b:` vs `aXb:`), the limiter's window from `init`, 20 concurrent first hits count 1 to 20 in one window; one-time store payloads with `$`-strings stored as given, a state never accepted as a code (and not spent by trying), a duplicate stored id retried with a fresh key (insert-only filter, never overwriting), 3 collisions fail with `SharedStateError` `KeyCollision`, `clear()` per kind.
- **Automated:** `qa/backend-tests/features/shared-auth.feature` (`@multi-instance @shared-auth`, 18 scenarios), QA's `qa/backend-tests/features/mi-pr1-review.feature` (`@mi-pr1-review`, 4 scenarios) and `qa/backend-tests/features/shared-stores.feature` (`@shared-auth`, 8 scenarios). Self-checked by mutation (17 mutants of the stores and limiters: ignoring expiry, not burning expired values, the instance clock for `expiresAt`, windows that never end, the raw driver error, a no-op reset, per-instance prefixes, a non-atomic consume, decrement/get/init/resetKey/clear/escape/overwrite variants), each failing at least one of these scenarios.

## TC-042 — The first MongoDB connection at startup is retried; the port opens only once connected (F-5)
- **Requirement:** NFR-8; spec `dev/docs/10-startup-mongo-retry-spec.md` AC-1 to AC-13 (AC-11 to AC-13 and the review cases after QA's reviews, QA-F5-1/2/3).
- **Type:** Integration / Regression | **P1** (P2 for first-try, signals, reconnect and the probe)
- **Preconditions:** The real backend as a child process (`support/backend-process.js`: `node -r fixtures/startup/loopback-preload.js dev/backend/src/index.js`, 127.0.0.1 only, a minimal environment, an empty working directory so no `.env` is read), `MONGO_URI=mongodb://127.0.0.1:<p>/devradar_retry?serverSelectionTimeoutMS=2000`, and a MongoMemoryServer of the scenario's own on port `<p>`, started late, stopped, restarted or with access control. Processes and servers are stopped in an After hook.
- **Steps / expected result:**
  - Late MongoDB (AC-1): two warn lines `MongoDB connection attempt <n> failed (MongooseServerSelectionError: Unknown, MongoNetworkError code ECONNREFUSED); retrying in <s> s` (numbered 1, 2, ...), the process still running; once MongoDB starts, one `MongoDB connected after <n> attempts` (n = retry lines + 1), then one `Server listening on port <PORT>`; the `devs` indexes `github_id_unique` and `github_username_unique_ci` and the TTL indexes of `auth_one_time`, `rate_limits`, `account_leases` appear, the bus start marker is in `dev_events`; signed-in `GET /devs/me` answers 404 `dev_not_found`, `GET /devs` 200.
  - Port closed until connected (AC-7): after one and after two failed attempts a TCP connect to `PORT` is refused and no `Server listening` line exists; once MongoDB is up, an unknown route answers the JSON 404 `not_found` and `GET /auth/me` without a token 401 `token_missing`, with no restart.
  - First try (AC-2): with MongoDB up, no `MongoDB connect...` line at all; `GET /auth/me` answers 401.
  - Fatal (AC-5): `MONGO_URI=mongodb://` exits 1 within 1 s of its first output line (10 s of the start) and the whole output is the one line `MongoDB connection failed, not retrying (MongoParseError). Check MONGO_URI and the credentials.`; a wrong password against a MongoDB with access control does the same with `(MongoServerError, code 18)`.
  - No leaks (AC-6): the output of the wrong-password run, of a retrying run with `mongodb://usr-9f3:pw-7q2x@host-4k1.invalid:27017/db` (first line `(MongooseServerSelectionError: Unknown, MongoNetworkError code ENOTFOUND)`) and of a run with credentials that waited for a stopped MongoDB with access control and then connected contains no user, password, host, port, `mongodb://`, driver message or stack frame.
  - Signals (AC-8): `SIGTERM` or `SIGINT` while retrying ends the process by that signal within 1 s.
  - Reconnect (AC-9): after a first-try connection, MongoDB stopped (the bus logs its re-open line) and started again: `GET /auth/me` answers 401 again within 20 s, the process is still running, no `MongoDB connect...` line, `Server listening` once.
  - Probe (AC-10, rule 8): `fixtures/startup/retry-probe.js` runs the helper with the real mongoose for 15 failed attempts (closed port, 200 ms selection, 10-40 ms injected backoff), then connects: it exits by itself with code 0, logs 15 retry lines and `MongoDB connected after 16 attempts`, the `Dev.init()` it started before the first attempt built `github_id_unique` and `github_username_unique_ci`, and there is no process warning (`MaxListenersExceededWarning`) or unhandled rejection.
  - Unit (`unit/connectWithRetry.test.js`, fake timers): first try connects once, logs nothing, leaves no timer; waits `d/2 + random*d/2` with `d` = 1, 2, 4, 8, 16, 30, 30, 30 s, never early, one pending timer at a time, none once connected; no attempt limit (60 failures); retried: the four server-selection/network classes and the codes `ENOTFOUND` (also `querySrv`), `EAI_AGAIN`, `ECONNREFUSED`, `ECONNRESET`, `ETIMEDOUT`, `EHOSTUNREACH`, `ENETUNREACH`, `ESERVFAIL`, `ECANCELLED`; fatal with one call and one line: `MongoServerError` 18 and 13, a real driver `MongoParseError`, `MongoAPIError`, `MongoMissingCredentialsError`, a plain `MongooseError`/`Error`, non-error values; log lines never echo the URI, credentials, host, message, or an error name/code that is not a plain identifier.
  - After QA's review (all child-process, fakes on 127.0.0.1): a fake mongod answering as MongoDB 4.2 is retried with `(MongooseServerSelectionError: Unknown, MongoCompatibilityError)` and no address, wire-version text or URI in the output (AC-13); a fake DNS server refusing every query (`-r fixtures/startup/dns-preload.js`) makes `mongodb+srv://usr-9f3:pw-7q2x@cluster0.example.test/db` retry with `(Error, code EREFUSED)`, the DNS server asked at least twice, no credential, SRV name or `querySrv` in the output (gap 4); `PORT=99999` prints exactly `Invalid PORT "99999": it must be a TCP port number from 1 to 65535.` and exits 1 within 1 s of it, and a port held by another process exits 1 with exactly `Could not listen on port <N> (Error, code EADDRINUSE). Check PORT and that no other process uses it.` (AC-12); a MongoDB with access control and no credentials in the URI: it listens, `GET /auth/me` answers 500 `internal_error`, no connection line (gap 5); QA's `startup-retry-review.feature`: a fake mongod dropping between the monitor's and the pool's handshakes makes the first retry line `(MongoPoolClearedError)`, no fatal line, still running (QA-F5-2).
  - Unit after QA's review: exactly the `node:dns` codes of a lookup with no usable answer are transient (real `querySrv` shapes: `ETIMEOUT`, `ENODATA`, `EREFUSED`, ...), every other code node:dns exports is fatal (`EBADNAME`, ...), a malformed `mongodb+srv://` URI stays a fatal `MongoParseError`, `MongoPoolClearedError` and an unknown `MongoNetworkError` subclass are transient; retry lines with real driver `TopologyDescription`s (down, TLS reset, untrusted certificate, `ReplicaSetNoPrimary`, `MongoCompatibilityError`, duplicates once, at most 5 details) never name a host; an aborted signal ends the wait at once, makes no further attempt and rejects with `AbortError`, also for an attempt in flight; `parsePort`. QA's `unit/connectWithRetryReview.test.js`: a real `querySrv ETIMEOUT` from a silent DNS server and a real `MongoPoolClearedError` are retried.
- **Automated:** `qa/backend-tests/features/startup-retry.feature` (`@startup-retry`, 16 scenarios), QA's `startup-retry-review.feature` (2 scenarios: QA-F5-2 and QA-F5-3, a misformatted `mongodb+srv://` host name exits 1 with `(Error, code EBADNAME)`), `qa/backend-tests/unit/connectWithRetry.test.js` (74 tests), QA's `unit/connectWithRetryReview.test.js` (6 tests) and `unit/connectWithRetryDnsCodes.test.js` (QA-F5-3, 13 tests).

## TC-043 — Liveness and readiness endpoints for load balancers (multi-instance PR5, F-1)
- **Requirement:** NFR-9, NFR-5; spec `dev/docs/08-health-endpoint-spec.md` AC-1 to AC-13 (decided 2026-12-16: `/healthz` and `/readyz`, a `disabled` bus is not ready, index builds not gated).
- **Type:** Functional / Integration / Regression | **P1** (P2 for the 404 and `HEAD` cases)
- **Preconditions:** In-process instances (`createServer`) on 127.0.0.1 sharing the suite's MongoMemoryServer: "A" is the scenario's own, "B" and "C" from `startTestInstance`. "with a MongoDB check I control" rebuilds A and starts B with the `health` seam (`connection` whose `readyState` the steps set, a `ping` the steps steer: the real `admin().ping()` on the shared connection while "answering", or failing with a message carrying a URI and credentials, slower than 1 s, or hanging). "checks a MongoDB server of its own": a separate MongoMemoryServer and mongoose connection used only by that instance's readiness check. No request carries a token.
- **Steps / expected result:**
  - AC-1: with A's check failing, `GET /healthz` on A is 200, body exactly `{"status":"ok"}`, `Cache-Control: no-store`, no ping sent; `GET /readyz` is 503.
  - AC-2: A and B listening, bus tailing, real ping: `GET /readyz` 200 `{"status":"ok"}` with `no-store` on both.
  - AC-3: `createApp()` alone and the scenario's `createServer()` before `listen`: `/readyz` 503 `{"error":"service is not ready","code":"not_ready","details":[]}` (`/healthz` 200); once it listens and its bus has its start marker, 200.
  - AC-4: an instance started on an uncapped bus collection runs without the bus and answers 503 (`/healthz` 200, A still 200); a bus stopped on B makes B 503; with B's cursor killed and re-opens failing (no cursor open, state still `tailing`), `/readyz` on B is 200 on every call for 1.5 s while it retries 2 to 8 times, and after it re-opens (end-to-end outcome: it would pass without the latch, which the unit tests prove with a bus that goes back to `starting`).
  - AC-5 (outline): connection not open, ping failing, ping taking 1500 ms, ping hanging: `/readyz` on A turns 503 within 4 s, every answer 200 or 503 and within 1500 ms; `/healthz` on A and `/readyz` on B stay 200; once the check answers again, A is 200 within 6 s. Real mongod: stopped, 503 within 4 s, `/healthz` 200, started again on the same port, 200 within 30 s; paused with `SIGSTOP` after the cache expired, the next call answers 503 within 1500 ms, 503 on every call for 2.5 s, 200 within 10 s of `SIGCONT`.
  - AC-6: with a 300 ms ping, 50 concurrent `GET /readyz` all 200 with 1 ping sent; a call right after sends none; one after 2.1 s sends the second.
  - AC-7: the 503s for draining, MongoDB failing, bus disabled and not started are byte-identical and equal the body above; none of the kept responses (200 and 503, `GET` and `HEAD`, both routes) contains, in body or headers, a version string, `version`, `uptime`, the host name, a 24-hex id, an instance origin, `mongo`, `dev_events` or `account_leases`.
  - AC-8: with the sign-in, session and profile limiters exhausted for 127.0.0.1 (429s), `/healthz` and `/readyz` keep answering 200.
  - AC-9: `POST /healthz`, `POST /readyz`, `PUT /readyz`, `PATCH /readyz`, `PATCH /healthz`, `DELETE /healthz`, `GET /health`, `GET /ready` answer the JSON 404 `{"error":"Not found","code":"not_found","details":[]}` with no `Cache-Control`; `HEAD /healthz` and `HEAD /readyz` answer 200 (503 after draining) with no body and `no-store`; `GET /healthz/`, `/HEALTHZ`, `/healthz?x=1`, `/readyz/`, `/ReadyZ`, `/readyz?x=1` answer 200 `{"status":"ok"}` with `no-store`; `OPTIONS /readyz` is the CORS preflight, 204 with no body and no `Cache-Control`.
  - Rule 5, no `ETag`: `GET /healthz` and `GET /readyz` with `If-None-Match` set to the weak tag Express would compute for `{"status":"ok"}`, or `*`, answer 200 `{"status":"ok"}` with `no-store` and no `ETag` header (all four were 304 before the fix); the 503 of a draining instance, `GET` and `HEAD`, carries no `ETag` either.
  - QA-H-1 (`health-review.feature`, `unit/healthReview.test.js`): a ready instance whose next ping takes 700 ms; while a `GET /readyz` waits for it, the instance begins draining (or its bus stops); the next call answers 503 and so does the waiting one once its ping answers, `/readyz` stays 503 for 300 ms, and the readiness lines are exactly one `log` ready and one `warn` `not ready (draining|bus_not_tailing)`. Unit: the same with a fake bus and a held ping, 4 tests. All failed before the fix.
  - AC-10: after `beginDraining()` (twice), `/readyz` is 503 on every call for 2.5 s, `/healthz` 200, and a signed-in `GET /devs` still 200.
  - AC-11: recorded log lines starting with `Readiness:` are exactly: `log` `Readiness: ready, GET /readyz answers 200`, `warn` `Readiness: not ready (mongodb_unreachable), GET /readyz answers 503`, `log` ready again, `warn` `Readiness: not ready (draining), GET /readyz answers 503`, over many probes; no recorded line contains `mongodb://`, the fake credentials or host, `ECONNREFUSED`, the suite's MongoDB `host:port` or a 24-hex id.
  - AC-12: A's failing check or A's draining leaves B 200.
  - AC-13: without a token `/healthz` and `/readyz` are 200 while `GET /devs`, `POST /devs`, `GET /search`, `GET`/`PUT`/`DELETE /devs/me` and `GET /auth/me` are 401, and a socket without a token is refused with `token_missing`; unit: the routes without `requireAuth` are exactly `GET /healthz`, `GET /readyz`, `GET /auth/github`, `GET /auth/github/callback`, `POST /auth/token`, the health routes have their handler alone (no limiter) and come before every token route.
  - Unit (`unit/health.test.js`, fake bus, connection and clock): defaults 1000 ms / 2000 ms; each check and its name in order; the latch (set by `bus.ready()` or a probe, never by a `disabled`/`stopped` end); readyState 0/2/3/99 send no ping; a synchronously throwing ping is a failure; the default ping is `connection.db.admin().ping()`; draining one-way and idempotent; 50 concurrent probes, 1 ping; cache of successes and failures; the 1 s timeout measured; a ping unanswered past its timeout reused, not doubled; no timer left; log lines per transition, none for an instance never ready, none with the ping's error; the handlers (fixed bodies, `no-store`, no `Retry-After`, 503 if readiness throws); a bus whose tailer died (`tailing stopped`) reports `stopped` (readiness `bus_not_tailing`, `whenPushed` `off`).
  - Startup (`startup-retry.feature`, real `index.js`): once it listens after MongoDB came up late, `/healthz` 200 and `/readyz` 200 within 5 s; with access control and no credentials, `/readyz` 503 `not_ready` (the ping needs no authentication, the bus never tails).
- **Automated:** `qa/backend-tests/features/health.feature` (`@health`, 18 scenarios, 26 with the outline rows), `qa/backend-tests/unit/health.test.js` (39 tests), and two scenarios of `startup-retry.feature`.

## TC-044 — Graceful shutdown on SIGTERM and SIGINT (multi-instance PR6, F-2)
- **Requirement:** NFR-10, NFR-9; spec `dev/docs/09-graceful-shutdown-spec.md` AC-1 to AC-13 (decided 2026-12-16: drain 5 s, request wait 10 s, ceiling 25 s; exit 1 when a wait was cut short; `SIGINT` skips the drain delay).
- **Type:** Functional / Integration / Regression | **P1** (P2 for AC-11 and AC-12)
- **Preconditions:** In process: instances (`createServer`) on 127.0.0.1 sharing the suite's MongoMemoryServer ("A" the scenario's own, "B" and "C" from `startTestInstance`); "instance A shuts down gracefully" installs `createShutdown` with an emitter for signals, a recorded log, an `exit` stub that records the code and a snapshot (connections, steps, leases stored, events received), and short bounds (`drainDelayMs` 0 to 5000, `requestWaitMs` 300 to 10000, `timeoutMs` 800 for AC-6); step 8 closes a stand-in for mongoose (the suite's shared connection stays open). Child process (`@backend-process`, `startup-retry.feature`'s steps and hooks): the real `dev/backend/src/index.js` with its own MongoMemoryServer, real signals, the default timings unless a scenario sets `SHUTDOWN_*`, and a `-r` preload (`features/fixtures/shutdown/mongoose-close-probe.js`) that logs when the backend's mongoose connection closes. A write is held in flight by the latch on the next `Dev.findOneAndUpdate` (inside the account's task). AC-7 runs a real `socket.io-client` (WebSocket only, default reconnection) through `support/tcp-balancer.js`, a TCP balancer on 127.0.0.1 that dials A first and B when A refuses.
- **Steps / expected result:**
  - AC-1/AC-9: right after `SIGTERM` to A (drain delay 1500 ms, request wait 1000 ms), `/readyz` on A answers the 503 `not_ready` body while `/healthz` answers 200, a signed-in `GET /devs/me` and `PUT /devs/me` answer 200, a new TCP connection is accepted, A still listens and B's `/readyz` stays 200; A exits 0 within 4000 ms, its listener closed no sooner than 1500 ms after the signal, steps `readiness, drain delay, listener, requests, sockets, bus, context, mongodb`, its MongoDB connection closed once, and exactly two log lines (`Shutting down (SIGTERM)`, `Shutdown complete; exiting with code 0`). `SIGINT` with a 5000 ms drain delay: listener closed within 300 ms, new connections refused, exit 0 within 1500 ms, `drain delay (skipped)`.
  - AC-2: a watcher on B; my `PUT /devs/me` on A held at the database; `SIGTERM` (drain 100 ms, wait 5000 ms): A's listener closes within 1000 ms and A has not exited after 1000 ms; once released, the PUT answers 200, the watcher gets `dev-updated` within 3 s, A exits 0 within 5000 ms; at the exit the PUT had been answered, the watcher had its event, and my lease was stored free (owner null) with a watermark naming A's `dev-updated` bus event; MongoDB connection closed once.
  - AC-2 / rule 6, step 6: with A's leases handed back after my registration, the next hand-back that stores a watermark written 500 ms late; my PUT held, `SIGTERM` (drain 0), released: 200, A exits 0 within 3000 ms, and at the exit my lease was stored free with its `dev-updated` watermark (fails if `accountLeases.idle()` resolves at once).
  - AC-3: an idle keep-alive connection that served `GET /healthz`, and my PUT held on another keep-alive connection; `SIGTERM` (drain 300 ms): the idle connection is still open after 200 ms; the listener closes within 1000 ms, a new connection is refused, the idle connection is closed within 500 ms; once released, the PUT answers 200 with `Connection: close` and its connection closes within 500 ms; exit 0.
  - AC-4: a watcher on C; my PUT on A held at the database and A's next bus write taking 500 ms; `SIGTERM` to A, then my `DELETE /devs/me` on B started at once and the PUT released: the PUT answers 200, the DELETE 204 (no `profile_busy`), C receives `new-dev, dev-updated, dev-deleted` in that order, A exits 0.
  - AC-5: a PUT held past a 300 ms request wait: exit 1 within 3000 ms, log exactly `Shutting down (SIGTERM)`, `Shutdown: requests or profile writes still running after 300 ms (their account leases are released next); continuing`, `Shutdown complete; exiting with code 1`; step `requests (cut short)`; no account lease held at the exit.
  - AC-6: ceiling 800 ms (drain 0, wait 5000 ms) with a PUT stuck at the database, or a MongoDB close that never settles: exit 1 between 800 and 1300 ms after the signal, log exactly `Shutting down (SIGTERM)` and `Shutdown: not done after 800 ms (SHUTDOWN_TIMEOUT_MS); exiting with code 1`, no further step within 500 ms. Child: a `SIGSTOP`ped mongod and a signed-in PUT sent 500 ms before `SIGTERM` (drain 0, wait 1000, ceiling 9000): exit 1 within 10000 ms, with the request-wait warning for 1000 ms.
  - AC-7: a client with default reconnection, connected through the balancer (so to A); after `SIGTERM` it is disconnected with `transport close` within 3000 ms and reconnects by itself within 5000 ms, now subscribed on B; A exits 0 with 0 sockets connected; a registration on B then reaches the client (`new-dev` within 3 s).
  - Step 5, a client that never answers the close: a raw TCP client completes Socket.io's WebSocket upgrade (engine.io open packet received) and then never writes; `SIGTERM` (drain 0): 1500 ms later it has received a close frame and is still connected; it is disconnected between 1900 and 3000 ms after the signal; A exits 0 within 3500 ms, log exactly `Shutting down (SIGTERM)`, `Shutdown: dropped 1 socket connection(s) still open after 2000 ms; continuing` (info), `Shutdown complete; exiting with code 0`, step `sockets` done (coordinator's decision for the user, 2026-12-16).
  - AC-8: with a PUT held, a second signal 300 ms after the first (`SIGTERM`/`SIGTERM` and `SIGTERM`/`SIGINT` during a 5000 ms drain delay; `SIGINT`/`SIGINT` and, drain 0, `SIGTERM`/`SIGTERM` during the request wait) exits 1 within 100 ms of it, log exactly `Shutting down (<first>)` and `Shutdown: second signal (<second>); exiting now with code 1`, no further step within 500 ms. Child: a second `SIGTERM` 500 ms after the first exits 1 within 500 ms, no `Shutdown complete`.
  - AC-10 (child, default settings): `/readyz` 200, then 503 within 500 ms of `SIGTERM`; the port keeps accepting connections until 5000 ms after the signal, then refuses them; exit 0 within 10000 ms; the log has `Shutting down (SIGTERM)`, `[probe] mongoose connection closed`, `Shutdown complete; exiting with code 0` in that order, stderr only the PR5 line `Readiness: not ready (draining), GET /readyz answers 503`; no account lease held, the stored developer and the bus documents untouched; MongoDB sees no connection from the process within 2 s. `SIGINT`: the port refuses within 1000 ms, exit 0 within 2000 ms, same three lines.
  - AC-11: after A's context was already closed (as the test hooks do), `SIGTERM` still runs every step (`drain delay (skipped)`) and exits 0 within 3000 ms through the injected `exit`; the test process keeps running. Unit: no signal handler unless `signals` is given; `dispose()` removes them.
  - AC-12 (child): `SHUTDOWN_DRAIN_DELAY_MS=0`, `SHUTDOWN_REQUEST_WAIT_MS=-1`, `SHUTDOWN_TIMEOUT_MS=abc`: stderr is exactly the two warnings for `-1` (default 10000) and `abc` (default 25000); after `SIGTERM` the port refuses within 1000 ms and the exit is 0 within 3000 ms. `0`/`1000`/`1000`: stderr is exactly `Shutdown configuration warning: SHUTDOWN_TIMEOUT_MS=1000 is lower than the sum of the shutdown steps' bounds (9000); using 9000`.
  - Rule 8 (child): `SIGTERM` after one failed first-connection attempt exits 0 within 1000 ms, with `Shutting down (SIGTERM)`, `[probe] mongoose connection closed`, `Shutdown complete; exiting with code 0`, never `Server listening` nor a second attempt, the port refused.
  - QA's review (`graceful-shutdown-review.feature`, `unit/shutdownReview.test.js`), each failing before the fix: QA-S-1, two `PUT /devs/me` pipelined on one connection with the first held, `SIGTERM` (drain 0): both answered 200 (before: only the first, its `Connection: close` destroyed the connection); QA-S-3, a `PUT` whose client hangs up while its login lookup is held (before the write is queued): A has not exited 500 ms after `SIGTERM`, exits 0 once it is released, and the profile is stored with the new techs; QA-S-4 (child process), a signal 1500 ms into a first-connection attempt against a closed port with `serverSelectionTimeoutMS=20000`: exit 0 within 1000 ms, never listening; QA-S-2 (unit), `SHUTDOWN_REQUEST_WAIT_MS` or `SHUTDOWN_DRAIN_DELAY_MS` near 2147483647 never gives a ceiling above it, and a `SIGTERM` with the largest request wait does not exit at once.
  - QA's re-check (`unit/shutdownRecheck.test.js`, QA-S-5), failing before the fix: with the shutdown installed as at startup and no signal, 20 answered requests and 20 whose client hung up 20 ms in (the handler answers 150 ms later) are all collectable after a forced GC (before: the 20 hung-up responses, with their requests and Bearer headers, stayed reachable).
  - Unit (`unit/shutdown.test.js`, fake server, context and mongoose, fake timers): the step order and defaults; `SIGINT` and drain 0 skip; request tracking (Socket.io's requests excluded; a request whose client hung up counts until its handler ended the response) and `Connection: close` on the last response of each connection only (moved to a request pipelined later); queued writes keep step 4 waiting; each 2 s bound (step 5's drops the sockets still open with one info line and exit 0); upgraded sockets; `context.close()` timing; a failing step logs its error class only; the ceiling; a second signal; a server that never listened (an attempt in flight ended by force-closing the driver client, never once listening); `context.close()` never before the lease hand-back. `unit/shutdownConfig.test.js`: defaults, valid, empty and invalid values, the 20-character echo, the raised ceiling, capped at 2147483647. `unit/accountLeases.test.js`: `idle()` waits for parked leases and releases in flight, at once after `close()`.
  - Self-checked by mutation (14 mutants: no signal handler, no step 6, the context closed on the server's `close` during a shutdown, sockets ended with `io server disconnect`, no `Connection: close`, `SIGINT` waiting the drain delay, no ceiling, a second signal ignored, `idle()` resolving at once, queued writes ignored, no request wait, bounds never setting exit 1, the ceiling not raised, no readiness switch), each failing at least one of these tests; queued writes ignored only fails the unit tests; `idle()` resolving at once also fails the slow hand-back scenario since QA's review.
- **Automated:** `qa/backend-tests/features/graceful-shutdown.feature` (`@graceful-shutdown`, 19 scenarios, 23 with the outline rows), QA's `graceful-shutdown-review.feature` (`@graceful-shutdown-review`, 3 scenarios), `qa/backend-tests/unit/shutdown.test.js` (32 tests), `unit/shutdownConfig.test.js` (21 tests), QA's `unit/shutdownReview.test.js` (4 tests) and `unit/shutdownRecheck.test.js` (1 test), 5 `idle()` tests in `unit/accountLeases.test.js`, and the signal scenario of `startup-retry.feature`.

## TC-017 (Mobile) — Map centers on current location
- **Requirement:** FR-6.1
- **Type:** Functional | **P2**
- **Steps:** Grant location permission (Detox mock). Launch app.
- **Expected result:** `MapView`'s `initialRegion` matches the mocked device coordinates.

## TC-018 (Mobile) — Search renders markers for matching nearby developers
- **Requirement:** FR-6.2, FR-6.3
- **Type:** Functional | **P1**
- **Steps:** Seed backend, enter tech filter, tap search button.
- **Expected result:** One marker per matching developer appears; tapping shows correct callout content.

## TC-019 (Mobile) — Live update without re-searching
- **Requirement:** FR-6.4, FR-4.3
- **Type:** Integration | **P1**
- **Steps:** After a search, register a new matching developer via a direct API call while the app is foregrounded.
- **Expected result:** A new marker appears without the user tapping search again.
- **Since auth slice 5 (FR-6.6, US-7 "Live profile update"):** a matching developer on the map then updates their techs/location (`PUT /devs/me`): their marker moves/updates in place (callout shows the new techs) without a new search; a matching developer not on the map is added; a developer who deletes their profile (`DELETE /devs/me`) disappears. Automated with Jest (`dev/tests/mobile/pages/Main.test.js`, `services/devList.test.js`, `services/socket.test.js`); on a device it is manual (needs a second account updating from the web).

## TC-020 (Mobile) — Profile WebView navigation
- **Requirement:** FR-6.5
- **Type:** Functional | **P2**
- **Steps:** Tap a marker's callout.
- **Expected result:** Navigates to Profile screen; WebView source URI is `https://github.com/<github_username>`.

## TC-021 (Mobile) — Location permission denied does not crash
- **Requirement:** FR-6.1 (edge case)
- **Type:** Exploratory → promoted to regression | **P2**
- **Steps:** Deny location permission at OS level, launch app.
- **Expected result:** App does not crash; renders `null`/loading state gracefully (currently returns `null` indefinitely with no retry affordance — UX gap to flag, not necessarily a hard bug).
- **Since the location-settings change (FR-6.1):** the UX gap is closed. The screen (`testID` `location-error`) explains why there is no map:
  - Denied, the system can still ask (`canAskAgain` true; Android's first "Don't allow"): "Permita o acesso à localização para ver os devs perto de você", "Tentar novamente" (`location-retry-button`) shows the system prompt again; allowing it shows the map. No "Abrir configurações".
  - Denied for good (`canAskAgain` false; iOS after the first denial, Android after "Don't ask again" or the second denial): "A localização está bloqueada para o DevRadar. Ative-a nas configurações do aparelho para ver os devs perto de você.", "Abrir configurações" (`open-settings`) opens the app's page in the device settings, "Tentar novamente" checks again. Both are buttons with accessibility labels. If the settings cannot be opened: one warn log line, the screen stays.
  - Allow location in the settings, return to the app: the map appears without a system prompt and without tapping anything. Still denied on return: the message stays (no blank screen in between). While the system prompt itself is up, nothing extra is checked (no prompt storm).
  - Location unavailable (services off, no fix): "Não foi possível obter sua localização. Verifique se ela está ativada e tente novamente" with "Tentar novamente"; returning to the app does not re-check.
  - QA-LS-1 fix: never a blank screen and never a stale "allow it" while locating. From the first check, a "Tentar novamente" tap, or the moment a return-to-app read says granted, the screen shows a busy state (`testID` `location-loading`: spinner and "Obtendo sua localização…", `accessibilityState` busy, no buttons) until the map. A position that does not come within 15 s (`LOCATION_TIMEOUT_MS`; expo-location 57 has no timeout option) gives the "unavailable" message with a working "Tentar novamente", and leaving the screen cancels the timer. *QA-LS-2 fix:* the 15 s are wall-clock time, also while the app is not in front (Android's own "turn on location" dialog, opened by the read), so a position that arrives after the timeout still shows the map (nothing announced for it) as long as the screen is there and no newer check ("Tentar novamente") has started; after a retry, only the retry's read counts. A read that fails after the timeout changes nothing.
  - Screen readers: each new message (busy, denied, blocked, unavailable) is announced once (`AccessibilityInfo.announceForAccessibility`; `accessibilityRole="alert"` alone is not announced on Android); an unchanged message is not repeated on return to the app.
- **Automated:** Jest `dev/tests/mobile/pages/Main.test.js` ("location", "location permission": both denied variants, open settings resolving/rejecting/throwing, foreground re-check granted/still denied/now blocked/no position, no re-check without a permission message or after unmount, one check in flight; "reading the position": busy state on launch/retry/return, timeout with fake timers then a working retry, a late position after the timeout shows the map, ignored after a retry (still reading or ended blocked), late reject silent, timer cleared on unmount; "announcements"). QA: `qa/mobile-tests/unit/locationSettings.test.js` (QA-LS-1: after a return-to-app read says granted, the screen must stop saying "bloqueada" and must not offer a "Tentar novamente" that does nothing while the position is read; "Sair" during a return-to-app check or the position read after it changes nothing, and the next session's screen asks afresh) and `qa/mobile-tests/unit/locationTimeout.test.js` (QA-LS-2: the 15 s position budget must not run out while the app is not in front, e.g. Android's "turn on location" dialog opened by `getCurrentPositionAsync`; guards: a retry after a timeout gets a fresh budget and ignores the late first answer, a throwing permission read releases the check, unmount while asking reads and announces nothing, AppState flaps while blocked announce nothing). Maestro `qa/mobile-tests/maestro/03-permission-denied-no-crash.yaml` (Android, first denial: the "Permita" message). Manual on a device: "Don't ask again" / second denial, "Abrir configurações", return from the settings, iOS.

## TC-045 (Mobile) — Nearby devs list on the map screen (BUG-017 mitigation)
- **Requirement:** FR-6.7, FR-6.4, FR-6.5, FR-6.6; spec `dev/docs/12-nearby-list-spec.md` AC-1 to AC-16 (decided 2026-12-19)
- **Type:** Functional / Accessibility / Regression | **P1** (P2 for row content, empty state, displaced login)
- **Steps / expected result:**
  - Map shown: a "Ver lista" button (`nearby-list-toggle`, role button). Tapping it shows the list (`nearby-list`) and the button reads "Ver mapa"; tapping again shows the map with the same region and markers. Neither tap searches, reconnects the socket or re-creates the map. No toggle while locating, denied, blocked or unavailable.
  - Before a search, or after one with no result: "Nenhum dev encontrado por aqui. Tente outras techs ou outra região." (`nearby-list-empty`).
  - Search "ReactJS" with a ReactJS and a Go developer seeded: only the ReactJS developer's row (`nearby-item-<_id>`), with its name and techs; rows nearest first from the search's centre. A failed search keeps the rows and shows the error above them; a new search replaces them.
  - "Ver perfil" (`nearby-item-profile-<_id>`) opens the Profile screen; a displaced (`_stale_...`) or invalid login shows "Perfil do GitHub indisponível" (`nearby-item-no-profile-<_id>`), no button, and tapping the row opens nothing.
  - A registration nearby after the search adds a row without searching again (and the marker); `dev-updated` changes a row in place (re-sorted if it moved), `dev-deleted` removes it.
  - Screen readers: the map is hidden from them while the list is shown; each row is one element "<name>. Techs: <techs>. [<bio>.] Perfil do GitHub disponível/indisponível" followed by the button "Ver perfil de <name> no GitHub"; a search announces "N devs encontrados", a failed one its error (politely); live pushes announce nothing. A failed search in the list view shows the error above the rows, also after scrolling. Toggling never moves the native map to another parent (QA-N17-1).
- **Automated:** Jest `dev/tests/mobile/pages/MainNearbyList.test.js` and `services/nearbyList.test.js`, QA's `qa/mobile-tests/unit/nearbyListReview.test.js` (QA-N17-1 to 4); Detox `map-search.feature` `@nearby-list` (6 scenarios, Android and iOS; 2 more since spec 16, TC-048); Maestro `02` and `07` (list rows on both platforms), `08-nearby-list-profile`. Device runs pending (spec 6.5). Manual: a TalkBack and a VoiceOver pass.

## TC-046 (Mobile) — "Meu perfil": register and edit my profile (spec 14 delivery 1)
- **Requirement:** FR-6.8; spec `dev/docs/14-mobile-profile-spec.md` AC-1, AC-4 to AC-18, AC-23 to AC-27 (create/update rows), AC-32 to AC-40, AC-T1 to AC-T9, R1 to R14 (decided 2026-12-24). Delete (AC-19 to AC-22), the banner (AC-2, AC-3) and the map refresh (AC-28 to AC-31) are delivery 2: TC-047.
- **Type:** Functional / Accessibility / Negative | **P1** (P2 for validation, conflict and edge cases)
- **Steps / expected result:**
  - The map's header shows "Meu perfil" (`my-profile-button`) while locating, denied, blocked, unavailable, on the map and in the list; it opens `my-profile-screen` ("Meu perfil"), and back finds the map with its region, search text, results and socket unchanged.
  - No profile: an empty tech field, "Adicionar", "0 de 30 techs", "Sua posição atual: <lat>, <lng>", the disclosure, "Salvar". Add "ReactJS" (button or return key): one chip, field empty, "1 de 30 techs". "Salvar" reads "Salvando…", then "Perfil criado" and "Atualizar"; the backend holds exactly those techs at the device position (not rounded).
  - Chips: " ReactJS, ,Go " gives ReactJS, Go; blank or commas only does nothing; "ReactJS" again is refused ("ReactJS já está na lista.", field cleared), "reactjs" is added; 51 characters stay in the field (50 accepted, emoji counted as one); 29 chips + "A, B" adds A, keeps B ("Informe no máximo 30 techs."); removing a middle chip keeps the others' order; "C++", "C#", "Node.js" kept as typed. Text left in the field at save is added first; a refused part sends nothing.
  - With a profile: saved chips in order, "Localização salva", "Atualizar", no permission prompt; removing/adding chips then "Atualizar" resends the saved coordinates ("Perfil atualizado"); "Usar minha localização atual" or "Usar o centro do mapa" saves the new one. Deleted elsewhere: "Seu perfil não existe mais, cadastre-se novamente", back to "Salvar", chips and location kept. Stored duplicates and over-cap techs are shown and block the save with the matching message until removed.
  - Errors: 400, 409 `github_username_conflict` (+ "Sair"), 429, 503 `profile_busy`, offline/timeout, 500: the spec's pt-BR messages, never the server's English text; input kept, controls enabled, no automatic retry; 401 goes back to sign-in with the session message. A fast double tap sends one request; while saving every control is disabled. Leaving the screen or the session while a request is in flight changes nothing; reopening shows the server state.
  - Accessibility: the field is labelled "Techs", "Adicionar" is "Adicionar tech", each chip is one stop "Remover <tech>", reading order field, "Adicionar", counter, chips, location; each add/remove/result/error is announced once, politely; after a removal focus goes to the next chip, else the previous, else the field; controls are at least 44 x 44 pt.
- **Automated:** Jest `dev/tests/mobile/pages/MyProfile.test.js`, `routes.test.js`, `ProfileContext.test.js`, `services/techChips.test.js`, `services/profile.test.js`; Detox `qa/mobile-tests/e2e/profile.feature` (scenarios 1, 2, 5, 6 and 7 of spec 6.2, Android and iOS); Maestro `09-profile-register`, `10-profile-edit-delete` (the edit part). Device runs pending. Manual (spec 6.4): return key and composing on real keyboards, a TalkBack and a VoiceOver pass (focus after removal included), 200% text on a 320 pt screen (header and chips), real GPS and network loss.

## TC-047 (Mobile) — "Meu perfil": delete, the no-profile banner and the map after a change (spec 14 delivery 2)
- **Requirement:** FR-6.9; spec `dev/docs/14-mobile-profile-spec.md` AC-2, AC-3, AC-7 (banner), AC-15 (delete), AC-19 to AC-22, AC-23 to AC-27 (delete rows), AC-28 to AC-31, AC-34 (confirmation), section 10 (the banner, the screen and the map agree; reset per session).
- **Type:** Functional / Accessibility / Negative | **P1** (P2 for cancel, failures and races)
- **Steps / expected result:**
  - Banner: signed in without a profile, once the map (or list) is shown: "Você ainda não aparece para outros devs." with "Criar perfil" (opens "Meu perfil") and "Agora não" (hides it until the next launch or sign-in, also across later changes). Below the map and the list: never over the search field, the toggle, the search error or a row, above the home indicator / navigation bar. None with a profile, while the state is loading, for any other answer (500, 429, another 404, no answer), or while locating or denied. Gone after "Perfil criado", back after "Perfil excluído".
  - Delete: edit mode shows "Excluir meu perfil" after the save button (not in registration). Tapping it shows "Excluir seu perfil do DevRadar? Ele deixa de aparecer para outros devs." with "Confirmar exclusão" and "Cancelar" in its place, announced once, focus on "Cancelar"; nothing is sent. "Cancelar" closes it, focus back on "Excluir meu perfil", nothing changed. "Confirmar exclusão": "Excluindo…" (busy), every control disabled, one `DELETE /devs/me` even on a double tap; 204 or 404 `dev_not_found` gives "Salvar", no chips, an empty field, "0 de 30 techs", "Perfil excluído", the device position (read without a prompt); "Salvar" without techs sends nothing.
  - Delete failures: 429 "Muitas alterações em pouco tempo, tente novamente em alguns minutos.", 503 `profile_busy` "Perfil ocupado, tente novamente." (a manual retry works at once), no answer / timeout "Não foi possível falar com o servidor, verifique sua conexão e tente novamente.", 500 / 400 / another 404 "Não foi possível excluir o perfil, tente novamente.": the confirmation closes, the profile and unsaved input stay, focus on "Excluir meu perfil", no retry by itself; 401 ends the session. Offline then online: the same taps work; a lost answer retried gets 404 and ends as a 204.
  - Map and list: after a search, a save shows my values on my row at once and re-runs that search (its centre and techs, not the moved map or the typed text) without moving the map, announcing a count, reconnecting or duplicating me; I appear or drop out as I match. No search yet: no search runs. A failed refresh keeps the results, shows no error; a 401 ends the session. A delete removes my row and marker at once, without a search or a live event, also with a refresh in flight. A write answered after leaving "Meu perfil" still updates the banner and the map (same session only).
- **Automated:** Jest `dev/tests/mobile/pages/MyProfile.test.js` ("delete (US-3)", "what the map learns of a save"), `pages/MainProfile.test.js`, `routes.test.js`, `ProfileContext.test.js`, `services/profile.test.js`, `services/devList.test.js`, `maestroFlowTexts.test.js` (flows 03, 09, 10 match on iOS); Detox `profile.feature` scenarios 3 and 4 of spec 6.2 and the banner steps of scenario 1; Maestro `09` (from the banner), `10-profile-edit-delete`, `03` ("Meu perfil" with the location denied), and `01`, `02`, `07`, `08` with the banner on screen. Device runs pending. Manual (spec 6.4): the confirmation and the banner with TalkBack and VoiceOver (focus on "Cancelar", the announcement), the banner and the confirmation at 200% text on a 320 pt screen, real network loss during a delete.

## TC-048 (Mobile) — Map screen usability: large text, keyboard, empty search (spec 16)
- **Requirement:** FR-6.11; spec `dev/docs/16-map-screen-usability-spec.md` AC-1 to AC-23, R1 to R22 (decided 2026-12-25, recommended defaults Q1 to Q5).
- **Type:** Accessibility / Functional / Regression | **P1** (P2 for the search key and the empty-search details)
- **Steps / expected result:**
  - Largest text (Android font scale 2.0 on the Pixel 6a emulator, iOS AX5 on the iPhone 17 simulator), no profile: the banner is at most 40% of the map screen below the header (banner + map area); its text is whole and "Criar perfil" and "Agora não" are reached (scrolling inside the banner if needed) and respond. After a "ReactJS" search with a result and no error, the list's visible area is at least 200 pt and every part of every row can be scrolled to; "Ver perfil" sits below the row's details and opens the Profile screen. Default text: the banner looks as before and does not scroll.
  - Header at the largest text: "DevRadar", "Meu perfil" and "Sair" whole, not overlapping, each responding; no username above font scale 1.3 and "Meu perfil" shows "Conectado como <login>" whole; at 1.3 or less `signed-in-username` shows the login as before. On iOS a text size change while the app is open applies on return without a relaunch (header, banner, search area, list), with no capped text clipped: the header title, "Meu perfil", "Sair", the username, the toggle, the search error and the banner mount again at the new size, while the search, its results, the typed techs, the list view and the map stay (QA-MS-6). On Android the change re-creates the screen: drawn correctly at the new size, the search, results, list view and typed techs lost (user decision 2026-12-26, QA-MS-1: with `fontScale` handled in place React Native 0.86 kept the old text boxes, "Meu perfil" drawn as "Meu"). "Conectado como <login>" also shows while "Meu perfil" loads and on its load error (QA-MS-3). At font scale 1.3 or less the username's maximum width leaves "DevRadar" whole on 375-wide screens (100 at 1.0, 41 at 1.3; 77 at 1.3 on the 411 dp Pixel 6a).
  - At any size the search field, button, toggle, error and rows never overlap; a failed search's error is whole in both views; screen readers go search field, button, toggle, error, rows, banner with spec 12's labels.
  - Keyboard: "ReactJS" then "Buscar" or the keyboard's search key closes the keyboard and runs one search (same request and results); a failing search closes it too and shows the error; with the keyboard open, one tap on "Ver perfil" opens the profile.
  - Empty search: an empty field, spaces, commas or " , ,  " by either trigger sends no request, shows and announces "Digite pelo menos uma tech para buscar. Ex.: ReactJS" in `search-error` (both views) and closes the keyboard; results, markers, rows and the subscription do not change and no count is announced. A search still in flight that answers after a newer attempt never replaces that attempt's message nor announces itself (QA-MS-2); its results apply only if no newer search's results were applied already (QA-MS-4): after a newer valid search answered, an older one's late answer changes nothing (rows, subscription, the last search a save refreshes), while after an empty attempt the valid search in flight still shows its results, silently. Typing a tech and searching removes the message and searches as usual; " ReactJS, " is sent. 500, no answer and `503 profile_busy` keep their messages; a 401 ends the session.
  - No dependency, native, backend or web change; every existing testID kept; brand colours only from `theme.js`.
- **Automated:** Jest `dev/tests/mobile/pages/MainUsability.test.js`, `routes.test.js` ("the map header at every text size"), `maestroFlowTexts.test.js` (flow 11), and the existing suites updated for an empty field sending nothing (`Main.test.js`, `MainNearbyList.test.js`, QA's `locationSettings`, `nearbyListReview`, `signOutRace`); `styleSheetUsage.test.js` (every `StyleSheet.<name>` in `dev/mobile/src` exists, none is `absoluteFillObject`, gone in React Native 0.86) and MainUsability's "the overlay and the list backdrop each cover the whole map area" (QA-MS-5: both spread that missing export and were laid out under the map); MainUsability's and routes.test.js's QA-MS-6 tests (a font scale change gives the capped pieces new host instances, never the map, the search field or the list, and leaves exactly one node per testID with no duplicate key warning, QA-MS-7); QA's `mapScreenUsabilityReview.test.js` (QA-MS-2, QA-MS-3, QA-MS-4, QA-MS-7) and `androidFontScaleReview.test.js` (QA-MS-1: `fontScale` stays out of MainActivity's `configChanges`); Detox `map-search.feature` (2 `@nearby-list` scenarios) and `large-text.feature` (`@large-text`, 2 scenarios, the text size restored in `afterAll`; logs the heights and saves screenshots); Maestro `11-search-empty-and-keyboard`. Device runs pending. Manual (spec 6.4): VoiceOver and TalkBack (the message heard once, the order, focus kept when the keyboard closes), whole words and no clipped letters at the largest text on both platforms, that the banner visibly scrolls, the search key on real and third-party keyboards; screens under 375 pt are unverified.

## TC-022 — Config portability: mobile base URL is hardcoded
- **Requirement:** NFR-7
- **Type:** Regression (infra) | **P1**
- **Steps:** Attempt to point the mobile app at a CI-hosted backend without editing source.
- **Expected result (desired):** Configurable via env var like web's `VITE_API_URL` (`REACT_APP_API_URL` before the move to Vite).
- **Actual result:** Hardcoded `192.168.15.11` in both `dev/mobile/src/services/api.js` and `socket.js` — blocks CI automation until fixed. Tracked as BUG-001 (blocker for mobile CI).

---

## Traceability summary

| Requirement | Test Cases |
|---|---|
| FR-1 | TC-001, TC-002, TC-003, TC-004, TC-011, TC-012, TC-013, TC-031, TC-032, TC-037 |
| US-3 (auth) | TC-001, TC-002, TC-011, TC-012, TC-025 |
| US-4 (auth) | TC-031, TC-032, TC-033, TC-037, TC-038, TC-039, TC-040, TC-041 |
| US-6 (auth) | TC-015, TC-016, TC-023, TC-024, TC-025, TC-026, TC-029, TC-033 |
| US-5 (auth) | TC-027, TC-028 |
| US-7 (auth) | TC-019, TC-030, TC-034 |
| US-8, Q10 (auth) | TC-002, TC-031, TC-032, TC-034, TC-035, TC-036, TC-041 |
| FR-2 | TC-007, TC-027 |
| FR-3 | TC-008, TC-009, TC-010, TC-027 |
| FR-4 | TC-004, TC-005, TC-006, TC-019, TC-028, TC-031, TC-032, TC-038, TC-040, TC-041 |
| FR-5 | TC-014, TC-015, TC-016, TC-029, TC-033, TC-037 |
| FR-6 | TC-017, TC-018, TC-019, TC-020, TC-021, TC-030, TC-037, TC-045, TC-046, TC-047, TC-048 |
| Spec 14 (mobile profile) | TC-046 (delivery 1), TC-047 (delivery 2) |
| Spec 16 (map screen usability) | TC-048 |
| FR-7 | TC-012, TC-034, TC-035, TC-036 |
| NFR-1/2 | TC-010 |
| NFR-7 | TC-022 |
| NFR-8 | TC-042 |
| NFR-9 (health endpoints) | TC-043 |
| NFR-10 (graceful shutdown) | TC-044, TC-042 (signal while retrying) |
| US-1 (auth sign-in, rate limits) | TC-038, TC-039 |
