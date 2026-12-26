# DevRadar — BDD Test Scenarios

Written in Gherkin. These are the human-readable scenario source of truth — the executable `.feature` files in the automation scaffold (`/backend-tests`, `/web-tests`, `/mobile-tests`) mirror these 1:1. Each scenario references the Requirement ID(s) it verifies.

## Feature: Developer Registration (Backend) — covers FR-1, US-3

Since auth slice 2 (`dev/docs/03-auth-spec.md`, US-3), `POST /devs` requires a session token. The dev is
the token's GitHub login (a body `github_username` is ignored, Q9) and name/avatar/bio come from the
profile captured at sign-in (a snapshot as of sign-in): registration makes no GitHub API call. The full
executable set is `qa/backend-tests/features/registration.feature`; summary:

```gherkin
Feature: Developer registration as the signed-in GitHub user (US-3)

  Background:
    Given the developer database is empty

  Scenario: Registering without a session token is rejected
    When I submit a registration with github_username "gaearon", techs "ReactJS", latitude "-23.5505" and longitude "-46.6333"
    Then the response status should be 401
    And the response should be an auth error with code "token_missing"

  Scenario Outline: Registering with an expired or invalid session token is rejected
    Given I have a <kind> session token
    When I submit a registration with techs "ReactJS", latitude "-23.5505" and longitude "-46.6333"
    Then the response status should be 401 with code "<code>"
    # expired -> token_expired; tampered, foreign-signed, alg-none, malformed, profile-less, forged-profile,
    # id-less (issued before auth slice 6: subject = login, no GitHub id) -> token_invalid

  Scenario: Register as the signed-in user with the profile captured at sign-in
    Given I am signed in as "gaearon"
    When I submit a registration with techs "ReactJS, Redux", latitude "-23.5505" and longitude "-46.6333"
    Then the response status should be 200
    And the stored developer "gaearon" should have the name, avatar_url and bio of "gaearon"'s GitHub profile
    And the developer's techs should be ["ReactJS", "Redux"]
    And no call should have been made to GitHub's public users API

  Scenario Outline: A github_username in the body is ignored
    Given I am signed in as "alice"
    When I submit a registration with github_username "<body username>", techs "ReactJS", latitude "-23.5505" and longitude "-46.6333"
    Then the registered developer should be "alice"
    # body username: bob, gaearon, empty, ../orgs/x, -bad-name-

  Scenario: Registering again returns the existing profile unchanged
    Given a developer already exists with github_username "gaearon" and techs "Node.js"
    And I am signed in as "gaearon"
    When I submit a registration with techs "ReactJS", latitude "-23.5505" and longitude "-46.6333"
    Then exactly 1 developer with github_username "gaearon" should exist and its techs should be unchanged

  Scenario: A legacy profile is returned to its owner signing in with different letter case (US-8)
    Given a developer already exists with github_username "gaearon" and techs "Node.js"
    And I signed in through GitHub as "Gaearon"
    When I submit a registration with techs "ReactJS", latitude "-23.5505" and longitude "-46.6333"
    Then the registered developer should be "Gaearon" (the login as GitHub spells it, since auth slice 6)
    And the stored developer should belong to the GitHub account of "Gaearon" and keep techs "Node.js"
    And the database should contain exactly 1 developer

  Scenario: Registration triggers a real-time notification to a matching nearby listener
    Given I am signed in as "gaearon"
    And a client is connected via WebSocket at latitude "-23.5505", longitude "-46.6333" watching techs "ReactJS"
    When I submit a registration with techs "ReactJS", latitude "-23.5510" and longitude "-46.6330"
    Then the connected client should receive a "new-dev" event with github_username "gaearon"
    # Not notified: listener outside 10 km, or techs not matching (realtime.feature)

  @edge
  Scenario Outline: Invalid registration input is rejected with 400 (validation unchanged)
    Given I am signed in as "gaearon"
    When I submit a registration with techs "<techs>", latitude "<lat>" and longitude "<lon>"
    Then the response status should be 400

    Examples:
      | techs   | lat          | lon      |
      |         | -23.5505     | -46.6333 |
      | ReactJS | not-a-number | -46.6333 |
      | ReactJS | 91           | -46.6333 |

  @edge
  Scenario: Sign-in profile values are sanitized
    # null or invisible-only name -> login; bio cut to 160 characters (400 bytes); avatar_url kept only if https;
    # control and bidi-override characters replaced (registration.feature, unit/githubProfile.test.js)
```

## Feature: Developer Listing (Backend) — covers FR-2

```gherkin
Feature: List all developers

  Background:
    Given I am signed in as "gaearon"

  Scenario: Listing developers returns everyone regardless of location
    Given 3 developers exist scattered across different cities
    When I request the list of all developers
    Then the response status should be 200
    And the response should contain 3 developers
```

## Feature: Update and delete my profile (Backend) — covers FR-1.7 to FR-1.9, FR-4.5, FR-4.6, US-4, BUG-008

Automated in `qa/backend-tests/features/profile.feature` (auth slice 5).

```gherkin
Feature: Update and delete my own developer profile (US-4, BUG-008)

  Scenario: I can read my own profile (GET /devs/me); 404 dev_not_found without one; 401 without a token

  Scenario: Update my techs and location
    Given a developer already exists with github_username "gaearon" and techs "Node.js"
    And I am signed in as "gaearon"
    When I update my profile with techs " Elixir ,, Go ", latitude "-22.9068" and longitude "-43.1729"
    Then the response status should be 200
    And the developer's techs should be "Elixir,Go"
    And the stored developer "gaearon" should be at latitude "-22.9068" and longitude "-43.1729"

  Scenario: An updated profile shows up in search at its new location only
  Scenario: An update refreshes name, avatar and bio from the profile captured at sign-in
  Scenario: Updating when I have no profile is a 404 and creates nothing
  Scenario: Updating without a token (401 token_missing) or with an expired one (token_expired) changes nothing
  Scenario Outline: Invalid update input is rejected with the same 400 as registration
  Scenario: An update with only some of the fields is rejected (no partial PUT)
  Scenario: Identity fields in the update body (github_username, _id, name, avatar_url, bio, location) are ignored (Q9)
  Scenario Outline: The owner of a legacy profile in another letter case can update it (US-8)
  Scenario: Another user's profile cannot be changed or deleted through a /devs/<username> path (404 not_found)

  Scenario: Delete my profile: it is gone from the list and search, and I can register again
    Given a developer already exists with github_username "gaearon" and techs "ReactJS"
    And I am signed in as "gaearon"
    When I delete my profile
    Then the response status should be 204
    And GET /devs, GET /search and GET /devs/me no longer return it
    And registering again creates a new profile with the new techs

  Scenario: Deleting a legacy profile in another letter case; deleting without a profile (404); deleting twice (204, then 404)
  Scenario: Deleting without a token, with an invalid or an expired one is rejected (401) and deletes nothing

  @edge
  Scenario: Updates racing a delete do not crash or resurrect the profile
  @edge
  Scenario: An update applied just after a delete answers 404 and does not resurrect the profile

  # Live pushes (Q4)
  Scenario: An update is pushed as dev-updated, never as new-dev, to subscribers matching the new position and techs
  Scenario: Subscribers that only matched the old position or the old techs get no dev-updated
  Scenario: A rejected or not-found update pushes nothing
  Scenario: A delete is pushed as dev-deleted, with only the _id, github_id and login, to subscribers matching the last position and techs

  # Slice 5 review hardening (QA-AUTH5)
  @edge
  Scenario: A slow update followed by a delete announces dev-updated before dev-deleted
  @edge
  Scenario: Two updates are announced in the order they were applied
  @edge
  Scenario: Profile changes are rate limited per GitHub account (429 rate_limited; other accounts unaffected)
  @edge
  Scenario Outline: A techs list over the caps (31 techs, a tech over 50 characters) is rejected with 400, on registration and on update
  # Radius-edge guards for dev-updated / dev-deleted (BUG-002): features/auth-slice5-review.feature (QA)
```

## Feature: Profiles belong to a GitHub account; legacy profiles (Backend) — covers FR-7.1, FR-7.3, US-8, Q5, Q10

Automated in `qa/backend-tests/features/legacy-profiles.feature` (auth slice 6). A profile belongs
to a GitHub account by its numeric id (`github_id`); a legacy profile (no id) is matched by login in
any letter case and claimed by its owner's first write; a profile of another id that shows my login
is never mine.

```gherkin
Feature: Profiles belong to a GitHub account, and legacy profiles are claimed by their owner (US-8, Q10)

  Background:
    Given the developer database is empty

  # US-8
  Scenario Outline: A legacy owner claims their profile on the first update, in any letter case
    Given a developer already exists with github_username "<legacy username>" and techs "Node.js"
    And I am signed in as "<github login>"
    When I update my profile with techs "Go", latitude "-22.9068" and longitude "-43.1729"
    Then the response is the same record (same _id), now showing "<github login>"
    And the stored developer belongs to the GitHub account of "<github login>"
  Scenario Outline: A legacy owner claims their profile on the first registration, and its data is kept
  Scenario Outline: A legacy owner can delete their profile, in any letter case
  Scenario: Deleting a claimed legacy profile is pushed with its new GitHub id
  Scenario: Reading my legacy profile finds it without claiming or changing it
  Scenario: Legacy profiles remain visible in the authenticated list and search

  Scenario: Deploying onto a database with legacy profiles rewrites no document
    Given the database holds legacy developers stored by the pre-auth backend, without the new indexes
    When the backend builds its indexes at startup
    Then every legacy document is byte-for-byte as it was stored
    And the github_id index is unique and partial; the login index is still there
    And list, search and GET /devs/me (a read) still rewrite nothing

  # Concurrent claims: the current holder of a login and an account that renamed away (valid old token)
  @edge
  Scenario: Two accounts updating a legacy profile with the same login at once: one 200, the other 404, no 500
  @edge
  Scenario: Two accounts registering over a legacy profile with the same login at once: one 200, the other 409
  @edge
  Scenario Outline: A claim that loses the race leaves the profile to the winner (update/delete 404, register 409)

  # Q10: account 501 registered as "alice", renamed to "alice2" without signing in; 502 now holds "alice"
  Scenario: The new holder of a renamed login signs in: the previous owner's profile is displaced, never handed over
    # displaced = login "_stale_<_id>", github_username_stale, nothing else changed, not deleted, still listed
    # 502: GET/PUT/DELETE /devs/me 404; POST /devs registers "alice"
  Scenario: The new holder of a renamed login registers with a newer session: the previous profile is displaced
  Scenario: An older session never takes a login confirmed by a newer GitHub read (409 on registration)
  @edge
  Scenario: An older session's update keeps its own login when a newer read gave the login to someone else
  @edge
  Scenario: An update with a newer GitHub read displaces a profile still showing the session's login
  Scenario: The previous owner signs in under the new login: the profile is still theirs, and the old login is freed
  Scenario: The previous owner's next update also refreshes the login
  @edge
  Scenario: An older session of the same account does not set a refreshed login back
  Scenario: A login refreshed at sign-in is pushed as dev-updated

  # Displacement (QA-AUTH6-1, product decision: logins stay unique; a fresh GitHub read wins)
  Scenario: A displaced profile is pushed as dev-updated without its old login
  Scenario: A displaced profile gets its owner's current login back at the owner's next sign-in
  @edge
  Scenario: An older session of a displaced account does not take the login back
  @edge
  Scenario: A sign-in whose GitHub read is older than the holder's confirmed login displaces nothing
  Scenario: A legacy profile showing a login whose holder already owns a profile is displaced, not deleted
  Scenario: A sign-in does not displace a legacy profile its account can still claim
  @edge
  Scenario Outline: Three accounts that rotated their logins converge once each signs in, in any order
  @edge
  Scenario: Two accounts that swapped logins sign in at the same time: both converge, nothing hangs
  @edge
  Scenario Outline: A legacy profile stored with a null github_id is claimed like one without the field (PUT, POST, DELETE)
  Scenario: Two legacy profiles stored with a null github_id coexist under the unique index
  Scenario: The API never exposes when a login was last refreshed

  # QA review (auth-slice6-review.feature, QA-AUTH6-1..3)
  Scenario: Two accounts that swapped logins both sign in: each profile shows its account's current login
  Scenario: The previous owner signs in under a new login that a legacy profile shows: the old login is still freed
  Scenario: An older session does not set back the login of a claimed legacy profile (update, and registration)
  Scenario: A sign-in that read GitHub before a rename, redeemed after a newer sign-in, does not set the old login back

  # QA re-check (auth-slice6-recheck.feature, QA-AUTH6-4/5)
  Scenario: The newest holder of a login registers after an older session of its previous holder registered it
  Scenario: The newest holder of a login registers after an older session of its previous holder claimed the legacy profile
  Scenario: A server clock that steps back between the callback and the token exchange does not break sign-in

  # Q10: the session identity is the GitHub id
  Scenario Outline: A session token without a GitHub id (issued before auth slice 6) is rejected as invalid
    # id-less, login-less, non-canonical-id, read-time-less (no login_read_at), read-after-issue
    # -> 401 token_invalid on /devs, /devs/me, /auth/me
  Scenario: Writes with a token issued before auth slice 6 are rejected and change nothing
  Scenario: Sign-in issues a token whose subject is the GitHub id, and GET /auth/me returns it
  Scenario Outline: A GitHub user lookup without a valid account id fails the sign-in
    # id missing, null, "810438" (a string), 0, -5, 1.5, above 2^53, true
    # -> redirect with error=sign_in_failed&reason=github_user_invalid, no sign-in code
```

The socket handshake refuses the same old tokens (`realtime-auth.feature`, kinds `id-less`,
`login-less`, `non-canonical-id`).

## Feature: Operator tool for legacy and displaced profiles (Backend) — covers FR-7.4, US-8

Automated in `qa/backend-tests/features/legacy-merge.feature` (spec
`dev/docs/04-legacy-merge-spec.md`, AC-1 to AC-25); the avatar id table (AC-6) and the parts that
need no database in `unit/githubAvatarId.test.js` and `unit/legacyDevsCli.test.js`. The scenarios
run the tool's commands in-process against the suite's MongoDB, and through the real script (a
separate process, `MONGO_URI` in its environment) for AC-25.

```gherkin
Feature: Operator tool for legacy and displaced profiles: list, assign, merge (spec 04, option A)
  # list (AC-1 to AC-4, AC-6b)
  Scenario: The listing shows every legacy developer with the owner hint, and writes nothing
  Scenario: The human-readable listing shows the same facts and suggests the merge
  Scenario: Without legacy developers the listing says so
  Scenario: A developer with a github_id is never listed, and its avatar is never used as evidence
  # assign (AC-7 to AC-15)
  Scenario: Assign is a dry run unless --apply
  Scenario Outline: Assign with --apply sets the github_id and keeps everything else (legacy, displaced)
  Scenario: The owner gets their displaced profile back at their next sign-in (AC-9)
  Scenario: Assigning to an account that already has a profile is refused and points to merge (AC-10)
  Scenario: A developer that already has a github_id cannot be assigned (AC-11)
  Scenario Outline: The avatar id guards assign unless --force (AC-12)
  Scenario Outline: --from-avatar refuses without avatar evidence (AC-13)
  Scenario Outline: Assign loses a race to the API: changed since read, nothing written
    # the dev is claimed, displaced or deleted between the tool's read and its write
  Scenario: The owner registers between the tool's check and its write: the github_id index refuses it (AC-14)
  Scenario: Two operators assigning the same developer at once: exactly one wins
  Scenario: Without the github_id unique index assign is refused
  Scenario Outline: Invalid ids are refused before anything is read or written (AC-15)
  # merge (AC-16 to AC-20)
  Scenario: Merge is a dry run unless --apply
  Scenario: Merge deletes the displaced developer, keeps the owner's profile byte for byte, and prints the deleted document (AC-17)
  Scenario: A merged developer is restored from its recovery record as a displaced developer
  Scenario: A restored legacy developer that still showed a login comes back displaced and cannot be claimed by that login
  Scenario: A recovery record whose login was taken meanwhile is restored displaced, without touching the new holder
  Scenario Outline: restore refuses a record that is not a developer as merge prints it
    # techs not an array of strings, unknown field, future or non-date seen_at, no login, wrong types, not a Point, github_id
  Scenario: restore checks its file before connecting to the database
  Scenario: The listing shows techs that are not an array as what they are
  Scenario Outline: Merge loses a race to the API: nothing is deleted
  Scenario Outline: Merge refuses a wrong pair (AC-19)
  Scenario Outline: The avatar id guards merge unless --force (AC-20)
  # duplicates (AC-21), live events (AC-22), security (AC-24, AC-25)
  Scenario: Two legacy developers with the same avatar id: flagged, --from-avatar refuses, assign one then merge the other
  Scenario: The tool sends no live event; the help says clients see changes on their next search
  Scenario: No request or handshake, whatever it carries, attributes, merges or deletes a legacy developer (AC-24)
  Scenario: The command line reads MONGO_URI from the environment and names the database before writing (AC-25, AC-27)
  Scenario: The command line takes no connection string as an option
  Scenario: The command line never prints the credentials in MONGO_URI, even when it cannot sign in
  # QA review (legacy-merge-review.feature, QA-LM-1..3 and guards)
  Scenario: QA-LM-1 The human-readable listing never prints raw control or bidi characters, whatever the stored _id
  Scenario: QA-LM-2 The avatar host counts are right for any host name
  Scenario Outline: QA-LM-3 Merge refuses a target that no GitHub account can own (github_id 0, -1, 1.5, false, "501"), even with --force
  Scenario: QA-LM guard: restore never inserts a developer that has a github_id
  Scenario: QA-LM guard: restore is refused without the unique login index
  Scenario: QA-LM guard: the owner deletes their profile during a merge: the legacy record is still printed, with a warning
  Scenario: QA-LM guard: assigning to an account that has a profile is refused already on a dry run (AC-10)
  Scenario: QA-LM guard: the command line never builds an index, so a missing github_id index still refuses assign
  Scenario: QA-LM guard: stored control and bidi characters are escaped in every command's output, and the recovery record restores them (displaced, spec restore decision)
```

## Feature: Claim guard for legacy profiles (Backend + Web) — covers FR-7.3, FR-7.4, US-8, Q5

Automated in `qa/backend-tests/features/claim-guard.feature` (spec `dev/docs/05-claim-guard-spec.md`,
AC-1 to AC-17) and `qa/web-tests/features/claim-guard.feature` (AC-18). The four races of
`legacy-merge.feature` where account 502 claims or deletes "alice" now seed an avatar without
evidence and use `--force` (AC-17).

```gherkin
Feature: A stranger holding a renamed owner's old login cannot claim the legacy profile (spec 05, B1)
  # AC-1 to AC-4 (@smoke @P1): avatar id 111, account 222 holds the login
  Scenario: POST /devs displaces the guarded developer and registers a fresh profile (AC-1)
  Scenario: PUT /devs/me is 404 and leaves the guarded developer untouched (AC-2)
  Scenario: DELETE /devs/me is 404 and deletes nothing (AC-3)
  Scenario: GET /devs/me does not show the guarded developer, and logs nothing (AC-4)
  # AC-5 to AC-7: no evidence against the claimer keeps today's rule
  Scenario: The avatar names the claimer: read-only on GET, claimed on the first PUT (AC-5)
  Scenario: The avatar names the claimer: POST returns the claimed developer (AC-5)
  Scenario: The avatar names the claimer: DELETE deletes the legacy developer (AC-5)
  Scenario Outline: The login matches in any letter case, for the guard as for the claim (AC-6)
  Scenario: A guarded developer in another letter case is a fresh registration with the claimer's spelling (AC-6)
  Scenario Outline: Without evidence against the claimer the legacy developer is claimed as before (AC-7)
  Scenario Outline: A hand-edited non-string avatar_url carries no evidence and the claim still works (@edge)
  # AC-8 to AC-11
  Scenario Outline: A guarded developer with github_id missing or null is treated identically (AC-8)
  Scenario Outline: An owned developer's avatar is never evidence: today's conflict rules (AC-8)
  Scenario: Signing in displaces a guarded developer and claims nothing; then GET is 404 and POST registers fresh (AC-9)
  Scenario Outline: Signing in leaves a legacy developer the account may claim untouched (AC-9)
  Scenario Outline: An account that owns a developer displaces the legacy holder of its login whatever its avatar (AC-10)
  Scenario: A guarded developer with a newer login state: POST is 409, PUT and DELETE 404, nothing written (AC-11, @edge)
  # AC-12 to AC-14 (@edge): races
  Scenario: The real owner claims while the stranger registers: no server error, the newest read wins (AC-12)
  Scenario: The real owner's claim lands just before the stranger's displacement: it is displaced as the owner's dev (AC-12)
  Scenario: The stranger's displacement lands just before the real owner's claim: the claim misses, 404 (AC-12)
  Scenario: A double-clicked registration displaces the guarded developer once and registers once (AC-13)
  Scenario: The avatar changes to another account's between the guard's read and the claim: the claim misses and is refused (AC-14)
  Scenario: The avatar changes between the guard's read and the claim of a registration: displaced, fresh profile (AC-14)
  # AC-15, AC-16
  Scenario: A body naming the guarded developer's avatar, id and login does not make it mine (AC-15)
  Scenario: list shows claimable_by for guarded, unguarded and displaced developers, and writes nothing (AC-16)

Feature: A legacy profile registered by another GitHub account is not mine (web, AC-18)
  Scenario: Signed in as a login whose legacy profile has another account's avatar: empty form, a fresh profile, both listed (AC-18)
```

## Feature: A profile write that gives up after concurrent changes is 503 profile_busy (Backend + Web + Mobile) — covers FR-1.3, FR-1.8, FR-1.9, FR-5, FR-6

Automated in `qa/backend-tests/features/profile-busy.feature` (all `@regression @P2`), the updated
"endless stream of older holders" scenario in `claim-guard-review.feature`,
`qa/backend-tests/unit/errorHandler.test.js`, `dev/web/src/services/{requestErrors,api}.test.js`
and `dev/tests/mobile/{services/authErrors,pages/Main}.test.js`. Exhaustion is forced by making
every conditional claim or displacement write miss.

```gherkin
Feature: A profile write that gives up after concurrent changes answers 503 profile_busy
  Scenario Outline: A legacy claim that loses every race answers 503 profile_busy: <method> <path>  (POST /devs, PUT /devs/me, DELETE /devs/me)
  Scenario: Reading my profile never gives up, even when every claim would miss
  Scenario Outline: Taking my login loses every race against its holder: <method> <path> answers 503 profile_busy  (POST /devs, PUT /devs/me)
  Scenario: Sign-in still succeeds when taking my login loses every race against its holder
  # QA-PB-1 fix: conditional writes match stored values
  Scenario: A legacy developer with a hand-edited string _id is claimed, then read, updated and deleted
  Scenario Outline: A legacy developer with the hand-edited github_id <github_id> is claimed and gets my id, then deleted  ("not-a-number", "", "0")
  # QA-PB-3 to QA-PB-6 fixes
  Scenario Outline: My developer stored with github_id 222 as a BSON <type> is mine, and my update stores <stored as>  (String, Decimal128 -> Int32; Int32, Long, Double kept)
  Scenario: GET /search finds a developer with a hand-edited string _id under that _id (QA-PB-4)
  Scenario Outline: A holder whose stored login state is no date can never be displaced: <method> <path> is a 500 naming it, not "busy, try again"  (POST /devs, PUT /devs/me)
  Scenario: Sign-in still succeeds when the login's holder can never be displaced

# QA review: qa/backend-tests/features/profile-busy-review.feature
Feature: QA review of 503 profile_busy (retry exhaustion)
  Scenario Outline: After a 503 profile_busy on <method> <path>, nothing stays queued and my next write succeeds
  Scenario: After a 503 profile_busy that held the login holder's key too, the holder's account can still write
  Scenario: Many concurrent writes of one account that all give up are each answered 503 and leave the queue empty
  Scenario Outline: A <method> <path> that gives up pushes no live event
  Scenario: An unexpected server error is still 500 internal_error, without Retry-After
  Scenario: A write that does not give up carries no Retry-After
  Scenario Outline: A legacy developer stored with <hand edit> is never answered "busy, try again" forever (QA-PB-1)
  Scenario Outline: A developer whose github_id names account 222 as a BSON <type> is never taken over by another account with its login (QA-PB-3)
  Scenario: A legacy developer changed and changed back around my claim is still claimed, not a 500
  Scenario: A claim and update of a hand-edited string _id store the same fields and BSON types as for an ObjectId (QA-PB-7)
  Scenario: GET /devs lists a developer with a hand-edited string _id under that _id (QA-PB-4)
  Scenario Outline: The operator tool lists a developer with the hand-edited github_id <github_id> that the API treats as legacy (QA-PB-5)
  Scenario: Two guarded developers whose string _ids differ only in letter case can both be displaced (QA-PB-6)
  Scenario Outline: A developer stored with the github_id <type> "<value>" is account 222's: mine to update, never another login holder's
  Scenario Outline: A developer stored with the github_id <type> "<value>" is never taken over by another account holding its login
  Scenario Outline: A developer stored with the github_id <type> "<value>" names no account: claimed by my login, unless its avatar names another account
  Scenario Outline: The operator tool does not list a developer stored with the owned github_id <type> "<value>"
  Scenario Outline: The operator tool's claimable_by agrees with the API for the legacy github_id <type> "<value>" and <avatar>
  Scenario: GET /devs and GET /search answer normal developers byte for byte as before
  Scenario: A guarded developer whose string _id holds control characters is displaced to a printable placeholder

# QA review: qa/web-tests/features/profile-busy-review.feature
Feature: QA review of 503 profile_busy, web
  Scenario: A 503 profile_busy on update says "try again" and keeps the typed values and the session
  Scenario: A 503 profile_busy on delete says "try again", deletes nothing and closes the confirmation
  Scenario: A 503 profile_busy on registration says "try again" and keeps the typed values and the session
  Scenario: A 503 that is not profile_busy still shows the backend's own text
```

## Feature: Reads and live updates require sign-in (Backend) — covers FR-2.1, FR-3.1, FR-4.1, US-5, Q6

```gherkin
Feature: Reading developers requires sign-in

  Scenario Outline: Reading without a valid session token is rejected
    Given I have <token>
    When I call GET "/devs" or GET "/search?latitude=...&longitude=...&techs=ReactJS"
    Then the response status should be 401 with code "<code>"
    And no developer is revealed
    Examples:
      | token                                         | code          |
      | no session token                              | token_missing |
      | an expired session token                      | token_expired |
      | a tampered/foreign-signed/alg-none/malformed token | token_invalid |

  Scenario: A token in the query string is not accepted
  Scenario: Search checks the session token before its parameters (401, not 400)
  Scenario: A 401 to the web app's origin still carries the CORS header

Feature: The live subscription requires sign-in

  Scenario: A client with a valid session token is subscribed and receives new-dev
  Scenario Outline: A handshake without, with an expired or with an invalid token is refused
    Then the client gets connect_error with data.code token_missing / token_expired / token_invalid
    And it is not connected and not in the server's subscriptions
  Scenario: A token in the query string or an Authorization header is not accepted (token_missing)
  Scenario: Authentication is checked before the subscription params
  Scenario: Refused clients get no pushes, and the server keeps serving signed-in clients
  Scenario: An open socket survives the expiry of its session token, a reconnect does not (Q6)
```

## Feature: Geospatial & Tech Search (Backend) — covers FR-3, NFR-1, NFR-2

```gherkin
Feature: Search developers by location and tech
  As a developer using DevRadar
  I want to find nearby developers who know specific technologies
  So that I can network with them

  Background:
    Given the following developers exist:
      | github_username | techs             | latitude  | longitude  |
      | near-match       | ReactJS,Node.js   | -23.5505  | -46.6333   |
      | near-no-tech     | Python            | -23.5506  | -46.6334   |
      | far-match        | ReactJS           | -22.9068  | -43.1729   |

  Scenario: Search returns only nearby developers with a matching tech
    When I search at latitude "-23.5505", longitude "-46.6333" for techs "ReactJS"
    Then the response should contain exactly 1 developer
    And the response should include "near-match"

  Scenario: Search excludes developers outside the 10km radius even with matching tech
    When I search at latitude "-23.5505", longitude "-46.6333" for techs "ReactJS"
    Then the response should not include "far-match"

  Scenario: Search excludes nearby developers without a matching tech
    When I search at latitude "-23.5505", longitude "-46.6333" for techs "ReactJS"
    Then the response should not include "near-no-tech"

  @edge
  Scenario: Search with a tech nobody has returns an empty list
    When I search at latitude "-23.5505", longitude "-46.6333" for techs "COBOL"
    Then the response should contain exactly 0 developers

  @regression
  Scenario: A developer exactly at the 10km boundary
    Given a developer "boundary-dev" exists exactly 10.0km from latitude "-23.5505", longitude "-46.6333" with techs "ReactJS"
    When I search at latitude "-23.5505", longitude "-46.6333" for techs "ReactJS"
    Then the inclusion of "boundary-dev" should match the documented $maxDistance boundary behavior (inclusive/exclusive — see NFR-2)
```

## Feature: Web — Sign-in and Registration Form — covers FR-5, US-6

Executable in `qa/web-tests/features/auth.feature` and `registration.feature`. GitHub is faked at the network
level (its authorize page via Playwright, its OAuth API via nock in the harness backend).

```gherkin
Feature: Sign in and out of the web app with GitHub (US-6)

  Scenario: Signed out, I only see the sign-in button
    When I open the DevRadar web app
    Then I see "Entrar com GitHub", and no form or developer list

  Scenario: Signing in shows my GitHub username and avatar, the form and the dev list
    Given GitHub will sign me in as "gaearon"
    When I open the DevRadar web app and sign in with GitHub
    Then I see "gaearon", my avatar, the form and the developer list
    And the address bar shows the app without the sign-in code

  Scenario: The session survives a page reload
  Scenario: Signing out clears the session and hides the app
  Scenario: Cancelling on GitHub shows "Login cancelado", and I can retry
  Scenario: A GitHub failure during sign-in shows a clear message
  Scenario: An expired session (on load, or during use) returns to the signed-out view with "Sessão expirada, entre novamente"
  Scenario: A forged sign-in callback link does not sign me in or navigate away

Feature: Register as the signed-in developer from the web app

  Scenario: Browser geolocation pre-fills the coordinates
    Given the browser grants geolocation permission
    And I am signed in with GitHub as "gaearon"
    Then the latitude and longitude fields should be pre-filled with the browser's coordinates

  Scenario: The registration form has no username field and registers the signed-in user
    Given I am signed in with GitHub as "alice"
    When I fill in techs "Elixir" and submit
    Then a new entry for "alice" should appear in the developer list without a page reload
    And the form should switch to update mode ("Atualizar") with the saved techs (since auth slice 5)

  @edge
  Scenario: Geolocation permission denied still allows manual entry
    Given the browser denies geolocation permission
    And I am signed in with GitHub as "gaearon"
    When I manually fill in latitude "-23.5505" and longitude "-46.6333"
    And I fill in techs "ReactJS" and submit
    Then a new entry for "gaearon" should appear in the developer list

  Scenario: Developer list loads existing developers after sign-in
    Given 2 developers are already registered in the backend
    When I sign in
    Then the developer list should show 2 entries

  # Auth slice 4 (GET /devs protected) and QA follow-ups from slice 3
  Scenario: The developer list is requested with my session token
  Scenario: A 401 on the developer list signs me out ("Sessão expirada, entre novamente")
  Scenario: A 401 for a token another tab has replaced keeps the new session
  Scenario: A session check that never answers shows the "unavailable" view instead of loading forever

Feature: Update and delete my profile from the web app (US-6 "Already registered", US-4)

  # Auth slice 5, automated in qa/web-tests/features/profile.feature
  Scenario: An already registered developer sees the form prefilled with the saved profile
    Given I have a profile with techs "ReactJS,Redux" in São Paulo
    And the browser reports a position in Rio de Janeiro
    When I sign in with GitHub
    Then the form shows "ReactJS, Redux" and the saved São Paulo coordinates, with "Atualizar" and "Excluir meu perfil"

  Scenario: Updating my profile changes the list and the backend ("Perfil atualizado", survives a reload)
  @edge
  Scenario: A rejected update shows the server's error and keeps the input
  @edge
  Scenario: Double-clicking "Atualizar" sends one update (buttons disabled while in flight)
  Scenario: Deleting my profile after confirming in the page returns the form to registration ("Perfil excluído"), no native dialog
  Scenario: Cancelling the confirmation keeps my profile
  Scenario: After deleting my profile I can register again
  Scenario: Registering switches the form to update mode
  Scenario: A legacy profile in another letter case is shown as mine
  @edge
  Scenario: Updating a profile that was deleted elsewhere offers registration again, with my input kept
  @edge
  Scenario: "Salvar" when another device already registered me keeps my input, one click from saving
  @edge
  Scenario: A profile deleted and registered again elsewhere is listed once after I update it

  # QA review of slice 5 (qa/web-tests/features/auth-slice5-review.feature)
  @edge
  Scenario: A 404 that is not dev_not_found on delete (or update) is not reported as a deletion (QA-AUTH5-1)
  @edge
  Scenario: Saving the update form unchanged works for a location the backend accepted, e.g. 0.0000001 (QA-AUTH5-2)

Feature: Old sessions and legacy profiles in the web app (auth slice 6, qa/web-tests/features/auth-slice6.feature)

  Scenario: A session stored before auth slice 6 shows the signed-out view, and signing in again works
    Given a session token without a GitHub id is stored
    When I open the web app
    Then I see the signed-out view with no message and the token is cleared
    And signing in with GitHub works again
  Scenario: The owner of a legacy profile in another letter case sees it, claims it by updating, and it is listed once
    # GET /devs/me reads the legacy profile without claiming it; the update claims it for my GitHub id
  Scenario: A profile displaced from my login stays listed without a GitHub link, and I can register as that login
    # "Perfil do GitHub indisponível" instead of "Acessar Perfil no GitHub"; the placeholder is never shown
```

## Feature: Mobile — Sign-in — covers FR-6.0, US-7

```gherkin
Feature: Sign in to the mobile app with GitHub

  Scenario: Signed out, I see "Entrar com GitHub" instead of the map
    Given the app has no stored session
    When the app launches
    Then I see the "Entrar com GitHub" screen and no map, no search and no location prompt

  Scenario: Sign in lands on the map, and /search and the socket use my token
    When I complete GitHub sign-in in the system auth session
    Then I land on the map with my username and "Sair" in the header

  Scenario: Closing the auth session shows "Login cancelado"
  Scenario: The session survives a relaunch (token in expo-secure-store, not AsyncStorage)
  Scenario: An auth failure from /search or the socket returns to sign-in with a message
    ("Sessão expirada, entre novamente" when expired), not an empty map
  Scenario: A token stored before auth slice 6 (no GitHub id) returns to sign-in on launch
    ("Sua sessão não é mais válida, entre novamente"), and signing in again works
    # Jest: dev/tests/mobile/SessionContext.test.js (also the socket refusing it as token_invalid)
  Scenario: "Sair" clears the token and closes the socket
```

## Feature: Mobile — Map Search & Live Updates — covers FR-6

```gherkin
Feature: Search and view developers on the map

  # Since auth slice 4 every scenario here starts signed in (see "Mobile — Sign-in").
  Background:
    Given I am signed in with GitHub

  Scenario: App centers the map on the current device location
    Given location permission is granted
    When the app launches
    Then the map should be centered on the device's current coordinates

  Scenario: Searching by tech shows matching nearby developers as markers
    Given developers matching "ReactJS" exist within 10km
    When I enter "ReactJS" in the search field and tap search
    Then markers for the matching developers should appear on the map

  Scenario: Tapping a marker shows the developer's callout details
    Given a developer marker is visible on the map
    When I tap the marker
    Then a callout should display the developer's name, bio and techs

  Scenario: Tapping the callout opens the GitHub profile
    Given a developer's callout is open
    When I tap the callout
    Then the app should navigate to the Profile screen
    And the Profile screen should load "https://github.com/<github_username>" in a WebView

  Scenario: A live "new-dev" event adds a marker without re-searching
    Given I have an active search for techs "ReactJS" centered on my region
    When a new developer matching "ReactJS" registers within 10km
    Then a new marker should appear on the map without me tapping search again

  # Auth slice 5 (US-7 "Live profile update"). Covered by Jest (dev/tests/mobile/pages/Main.test.js,
  # services/devList.test.js); on a device it needs a second, web-registered account (manual).
  Scenario: A live "dev-updated" event moves or updates a marker without re-searching
    Given a developer's marker is on my map
    When that developer updates their techs or location and still matches my search
    Then their marker moves/updates in place, without me tapping search again

  Scenario: A "dev-updated" event for a developer not on my map adds their marker
  Scenario: A live "dev-deleted" event removes the marker of a developer who deleted their profile

  # The list view (FR-6.7, spec dev/docs/12-nearby-list-spec.md, BUG-017 mitigation): rows are
  # real views, so these run on Android and iOS (qa/mobile-tests/e2e/map-search.feature
  # @nearby-list). Each one opens the list ("Ver lista") first. The toggle itself, the sort order,
  # dev-updated/dev-deleted rows and the announcements are covered by Jest
  # (dev/tests/mobile/pages/MainNearbyList.test.js, services/nearbyList.test.js).
  @smoke @nearby-list
  Scenario: Searching by tech shows matching nearby developers in the list
    Given developers matching "ReactJS" exist within 10km
    And the app is signed in with the nearby devs list open
    When I enter "ReactJS" in the search field and tap search
    Then rows for the matching developers should appear in the list

  @nearby-list
  Scenario: A list row shows the developer's name and techs
  @nearby-list
  Scenario: Tapping a row's profile action opens the GitHub profile
  @integration @nearby-list
  Scenario: A live "new-dev" event adds a row without re-searching
  @nearby-list
  Scenario: The list says so when no developer matches
  @nearby-list
  Scenario: A developer whose GitHub login was displaced has no profile action

  @edge
  Scenario: Location permission denied
    Given location permission is denied
    When the app launches
    Then the app should not crash
    And the map should not attempt to render without a region

  # Location-settings change (FR-6.1). Covered by Jest (dev/tests/mobile/pages/Main.test.js,
  # expo-location, Linking and AppState mocked); on a device it is manual (see TC-021).
  @edge
  Scenario: Denied while the system can still ask: "Tentar novamente" asks again
    Given location permission was denied and the system can still ask
    When the map screen opens
    Then I see "Permita o acesso à localização para ver os devs perto de você" and "Tentar novamente"
    And there is no "Abrir configurações"
    When I tap "Tentar novamente" and allow it
    Then the map is shown

  @edge
  Scenario: Denied for good: the message points to the device settings
    Given location permission was denied and the system will not ask again
    When the map screen opens
    Then I see "A localização está bloqueada para o DevRadar. Ative-a nas configurações do aparelho para ver os devs perto de você."
    And I see "Abrir configurações" and "Tentar novamente"
    When I tap "Abrir configurações"
    Then the app's page in the device settings opens
    # A failure to open the settings is logged and the screen stays (no crash).

  @edge
  Scenario: Allowing it in the settings and returning shows the map without another prompt
    Given the "bloqueada" message is shown
    When I allow location in the device settings and return to the app
    Then the map is shown, and no system prompt appeared

  Scenario: Returning to the app re-checks only while a permission message is shown
    # Not when the map is shown or location is unavailable (services off), not after leaving the
    # screen, never as a prompt, and never two checks at once.

  # QA-LS-1 (qa/mobile-tests/unit/locationSettings.test.js and Main.test.js)
  @edge
  Scenario: While the position is read the screen is busy, not blank and not "bloqueada"
    Given the "bloqueada" message is shown
    When I allow location in the device settings and return to the app
    Then I see "Obtendo sua localização…" with a spinner and no buttons until the map is shown

  @edge
  Scenario: A position that never comes ends as "unavailable" after 15 seconds
    Given location is allowed but no position arrives
    When 15 seconds pass
    Then I see "Não foi possível obter sua localização. Verifique se ela está ativada e tente novamente"
    And "Tentar novamente" reads the position again
    # QA-LS-2: the 15 s also run while the app is not in front (Android's "turn on location"
    # dialog). A position that arrives after them still shows the map, unless "Tentar novamente"
    # started a newer check since; a read that fails after them changes nothing.

  @edge
  Scenario: Accepting Android's "turn on location" dialog after more than 15 seconds still shows the map
    Given location services are off and the app shows the busy state
    When I take more than 15 seconds to accept the system's "turn on location" dialog
    Then I may briefly see the "unavailable" message
    And the map is shown as soon as the position arrives, without tapping "Tentar novamente"

  Scenario: Screen readers hear each new location message once
```

## Feature: Mobile — "Meu perfil": register, edit and delete my profile — covers FR-6.8, FR-6.9, spec 14

Automated on a device in `qa/mobile-tests/e2e/profile.feature` (`@profile`, Android and iOS:
presence through the list view's rows, never Android markers) and Maestro
`09-profile-register.yaml` (from the banner), `10-profile-edit-delete.yaml` and
`03-permission-denied-no-crash.yaml` ("Meu perfil" with the location denied). Everything else (each
AC-23 answer, the 30/50 caps, focus, roles and announcements, late answers, double taps, the
banner's layout, the silent refresh's races) is Jest: `dev/tests/mobile/pages/MyProfile.test.js`,
`pages/MainProfile.test.js`, `routes.test.js`, `ProfileContext.test.js`,
`maestroFlowTexts.test.js`, `services/techChips.test.js`, `services/profile.test.js`,
`services/devList.test.js`. Delete, the banner and the map refresh are spec 14 delivery 2.

```gherkin
Feature: Register and edit my profile from the app ("Meu perfil")

  @smoke @P1 @profile
  Scenario: Registering from the device location makes me appear in a search
    Given I have no profile
    And the app is signed in on the map
    And the no-profile banner is shown
    When I open "Meu perfil"
    And I add the tech "ReactJS" with the "Adicionar" button
    And I tap the save button
    Then the profile screen says "Perfil criado"
    And the save button reads "Atualizar"
    And my profile is stored with the techs "ReactJS" at the device location
    When I go back to the map and search "ReactJS" in the nearby devs list
    Then my row appears in the list
    And the no-profile banner is not shown

  @P1 @profile
  Scenario: Adding a chip with the return key and removing another updates my profile
    # Seeded "ReactJS, Go" plus another ReactJS developer: after "Rust" by the return key and
    # removing "ReactJS", a "ReactJS" search shows the other row but not mine; "Rust" shows mine.

  @P1 @profile
  Scenario: Deleting my profile with the confirmation removes my row and brings the banner back
    # Seeded "ReactJS" plus another ReactJS developer, found in the list view; "Excluir meu perfil",
    # the confirmation (profile still stored), "Confirmar exclusão": "Perfil excluído", "Salvar", no
    # chips, nothing stored. Back on the list: the other row stays, mine is gone without a new
    # search, the banner is back.

  @P2 @profile
  Scenario: Cancelling the delete confirmation keeps my profile
    # "Cancelar": the confirmation closes, "Atualizar", chips "ReactJS", the profile still stored.

  @P2 @profile
  Scenario: Saving without techs sends nothing
    # "Informe pelo menos uma tech.", no profile stored.

  @P2 @profile
  Scenario: A profile deleted elsewhere turns "Atualizar" into registration with my chips kept
    # DELETE /devs/me from the host while the edit form is open: "Seu perfil não existe mais,
    # cadastre-se novamente", "Salvar", chips "ReactJS, Go".

  @P2 @profile
  Scenario: A comma-separated entry becomes several chips and a duplicate is refused
    # "ReactJS, Go, Node.js" gives three chips in order; "Go" again: "Go já está na lista.", field empty.

  # Jest only (spec 6.1: 409, 429, 503 and 500 are verified there only)
  Scenario: "Meu perfil" is in the header in every location state, and back finds the map unchanged
  Scenario: Loading the profile fails: an error with "Tentar novamente", no form, no prompt
  Scenario: A 51-character tech (or 51 two-unit characters) stays in the field; 50 are accepted
  Scenario: With 29 chips, "A, B" adds A, keeps B and says the limit
  Scenario: Text not added yet is added at save; a refused part sends nothing
  Scenario: Stored duplicates and over-cap techs are shown and block the save until fixed
  Scenario: "Usar o centro do mapa" is offered only while the map has a region, and wins over a late device read
  Scenario: "Salvar" answered with an existing different profile keeps my input in edit mode
  Scenario: Each create/update failure shows its pt-BR message, keeps the input and never retries
  Scenario: 409 github_username_conflict offers "Sair", which signs out
  Scenario: A 401 on a save ends the session with the usual sign-in message
  Scenario: A fast double tap sends one request; every control is disabled while saving
  Scenario: Answers after leaving the screen or the session are ignored
  Scenario: After removing a chip, the screen reader focus goes to the next chip, the previous or the field
  Scenario: Opening the delete confirmation is announced and moves the focus to "Cancelar"; closing it returns the focus to "Excluir meu perfil"
  Scenario: Each delete failure (429, 503, no answer, timeout, 500, 400, another 404) closes the confirmation, keeps the profile and shows its message
  Scenario: A delete answered 404 dev_not_found (gone already, or a lost answer retried) ends like a 204
  Scenario: While deleting, every control is disabled, "Excluindo…" is shown, and a double tap sends one request
  Scenario: After a delete the form reads the device position without a prompt; nothing is registered until "Salvar"
  Scenario: A write answered after leaving the screen still updates the banner and the map (same session only)
  Scenario: The banner shows only for 404 dev_not_found, never for an unknown state, only with the map, below the map and list
  Scenario: "Agora não" hides the banner until the next launch or sign-in
  Scenario: After a save, my entry shows my values and the last successful search is re-run silently (same centre and techs)
  Scenario: No search yet (or only failed ones): a save runs no search
  Scenario: A failed refresh keeps the results and shows no error; a 401 on it ends the session
  Scenario: Live pushes during the refresh are kept; a newer search or save wins over an older refresh; I never appear twice
  Scenario: A delete removes my marker and row at once, also while a refresh is in flight
  Scenario: The text selectors of Maestro flows 03, 09 and 10 match on iOS as on Android
```

## Feature: Mobile — map screen usability: large text, keyboard, empty search — covers FR-6.11, spec 16

Automated on a device in `qa/mobile-tests/e2e/map-search.feature` (two `@nearby-list` scenarios),
`qa/mobile-tests/e2e/large-text.feature` (`@large-text`: the text size is set before the launch,
Android font scale 2.0 / iOS AX5, and restored in the feature's `afterAll`) and Maestro
`11-search-empty-and-keyboard.yaml`. Everything Jest can see (which elements are capped, the
username threshold, the row layout from 1.5, the layout without offsets, the banner's bound from a
simulated screen height, both triggers, the empty-search rules) is in
`dev/tests/mobile/pages/MainUsability.test.js`, `routes.test.js` and `maestroFlowTexts.test.js`.
Jest computes no layout: the heights (AC-1, AC-3), whole words and overlaps (AC-5, AC-9, AC-10) need
a device, with screenshots in the PR; spoken screen-reader output and third-party keyboards are a
person's check (spec 6.4).

```gherkin
Feature: The map screen at every text size, with the keyboard and an empty search

  @P1 @nearby-list
  Scenario: Searching with an empty field asks for a tech, then a valid search fills the list
    Given a developer matching "ReactJS" exists within 10km
    And the app is signed in with the nearby devs list open
    When I tap search with an empty search field
    Then the search error should say "Digite pelo menos uma tech para buscar. Ex.: ReactJS"
    When I enter "ReactJS" in the search field and tap search
    Then the search error should not be shown
    And the developer's row should appear in the list

  @P2 @nearby-list
  Scenario: The keyboard's search key runs the search
    # typeText + the return key, no search-button tap: the row appears, and its "Ver perfil" opens
    # the Profile screen with one tap.

  @P1 @large-text
  Scenario: At the largest text the banner's actions and a row's profile action can be reached
    # No profile (the banner shows): the banner is at most 40% of the map screen (banner + map area,
    # measured and logged), "Criar perfil" and "Agora não" are reached by scrolling the banner;
    # after "ReactJS" the list shows at least 200 pt, the row's "Ver perfil" is reached by
    # scrolling the list and opens the Profile screen.

  @P1 @large-text
  Scenario: At the largest text "Meu perfil" shows the login and "Sair" signs out
    # "DevRadar", "Meu perfil" and "Sair" in the header, no signed-in-username; "Agora não" hides
    # the banner; "Meu perfil" says "Conectado como e2e-mobile-user"; back, "Sair": the sign-in screen.

  # Jest only
  Scenario: Empty, spaces-only, commas-only and mixed (" , ,  ") fields send nothing, by the button or the search key
  Scenario: The empty-search message is announced once per attempt and shown in both views
  Scenario: An empty search keeps the results, markers, list order, subscription and the remembered last search, and announces no count
  Scenario: Typing does not clear the message; a valid search clears it when it starts
  Scenario: " ReactJS, " is sent as typed; 500, network errors and 503 profile_busy keep their messages
  Scenario: Both triggers dismiss the keyboard at once, before the answer, also on failure; a silent refresh does not
  Scenario: Only the search field, toggle, search error and banner (2.0) and the header (1.5) are capped; rows and the empty state are not
  Scenario: The header shows the username up to font scale 1.3 and not above, and follows a change without a relaunch
  Scenario: From font scale 1.5 a row's "Ver perfil" is below the details and the bio is whole
  Scenario: The search form, toggle, error and list are one column with no fixed offsets; the list is at least 8 pt below
  Scenario: The banner's maximum height is 40% of the laid-out map screen, safe area included, and it scrolls inside
  Scenario: The text selectors of Maestro flow 11 match on iOS as on Android
```

## Feature: The first MongoDB connection at startup is retried (Backend) — covers NFR-8, F-5

Automated in `qa/backend-tests/features/startup-retry.feature` (`@startup-retry @regression`, the
first scenario also `@smoke`), which runs the real `dev/backend/src/index.js` as a child process
against a MongoMemoryServer of its own (`serverSelectionTimeoutMS=2000` in `MONGO_URI`), and
`qa/backend-tests/unit/connectWithRetry.test.js` (schedule, classification, log text, topology
details, abort, `PORT`), plus QA's review: `startup-retry-review.feature` and
`unit/connectWithRetryReview.test.js` (QA-F5-1 `querySrv ETIMEOUT`, QA-F5-2 `MongoPoolClearedError`),
and `unit/connectWithRetryDnsCodes.test.js` (QA-F5-3: a misformatted SRV host name, `EBADNAME`, is fatal).

```gherkin
Feature: The first MongoDB connection at startup is retried, and the backend listens only once connected
  Scenario: A backend started before MongoDB keeps retrying, then connects, listens and serves (AC-1)
  Scenario: Until MongoDB is connected the port refuses connections, then it serves with no restart (AC-7)
  Scenario: With MongoDB up, the backend connects at the first try and logs no connection line (AC-2)
  Scenario: A malformed MONGO_URI ends the process at once with one line, before listening (AC-5)
  Scenario: A wrong password ends the process at once with one line naming only the class and code (AC-5, AC-6)
  Scenario: Retry lines name no credential, host or URI (AC-6)
  Scenario: A backend with credentials in MONGO_URI that waited for MongoDB logs none of them when it connects (AC-6)
  Scenario Outline: <signal> while the first connection is retried ends the process within 1 second (AC-8)  (SIGTERM, SIGINT)
  Scenario: After the first connection, a MongoDB restart is the driver's job: no exit, no new attempts (AC-9)
  Scenario: Many failed attempts with the real driver leak nothing, and an index build started before them still runs (AC-10, rule 8)
  # After QA's review
  Scenario: A MongoDB older than 4.4 is retried, and the retry line says why without naming the server (gap 3, AC-6)
  Scenario: A DNS server that refuses the SRV lookup of a mongodb+srv:// URI is retried (gap 4: DNS errors are retried)
  Scenario: An invalid PORT ends the process before any MongoDB attempt, with one line (nit 8)
  Scenario: A port already in use ends the process with one line once MongoDB is connected (nit 8)
  Scenario: Without credentials, a MongoDB with access control is connected but not authorized: it listens, and MongoDB routes answer 500 (gap 5)

# QA review: qa/backend-tests/features/startup-retry-review.feature
Feature: QA review of the startup MongoDB retry: real transient errors are retried
  Scenario: A MongoDB that goes away while the first connection is being set up is retried, not fatal (QA-F5-2)
  Scenario: A misformatted mongodb+srv:// host name is a malformed URI: one line and exit 1, not retried forever (QA-F5-3)
```

## Feature: Liveness and readiness endpoints for load balancers (Backend) — covers NFR-9, NFR-5, F-1

Automated in `qa/backend-tests/features/health.feature` (`@health`; `@smoke` for AC-1, AC-2 and
AC-13, `@edge` for AC-5, AC-6, AC-7, AC-9's 404 outline, the `ETag`, path-variant and `OPTIONS`
scenarios, all `@regression`; AC-12 also `@multi-instance`), `qa/backend-tests/unit/health.test.js`,
QA's review `health-review.feature` and `unit/healthReview.test.js` (QA-H-1), spec
`dev/docs/08-health-endpoint-spec.md` AC-1 to AC-13. Two more steps in `startup-retry.feature`
check the routes on the real `index.js` (200 once listening; `/readyz` 503 against a MongoDB with
access control and no credentials).

```gherkin
Feature: Liveness and readiness endpoints for load balancers (multi-instance PR5)
  Scenario: Liveness answers 200 with no credentials, even while the MongoDB check fails (AC-1)
  Scenario: A started instance with a tailing bus and a reachable MongoDB is ready (AC-2)
  Scenario: An instance is not ready before it listens, and ready once its bus tails (AC-3)
  Scenario: A disabled bus (dev_events exists uncapped) makes the instance not ready (AC-4, decision 2)
  Scenario: A stopped bus makes the instance not ready (AC-4)
  Scenario: Re-opening a dead bus cursor does not flip readiness (AC-4)
    (end-to-end only: the real bus stays `tailing` while it re-opens; the latch itself is unit-tested)
  Scenario Outline: A failing MongoDB check makes readiness 503 within about 1 s plus the cache window, and it recovers without a restart (AC-5)
    (connection not open, ping failing, ping slower than 1 s, ping hanging)
  Scenario: A real MongoDB server that stops makes readiness 503, and its return makes it 200 again (AC-5)
  Scenario: A real MongoDB server that stops answering makes readiness 503 after the 1 s ping timeout (AC-5)
  Scenario: Concurrent probes share one ping, and probes within 2 s of its result send none (AC-6)
  Scenario: Every cause answers the same 503 bytes, and no answer reveals anything about the deployment (AC-7)
  Scenario: Exhausted rate limiters leave both routes alone (AC-8)
  Scenario Outline: A health answer carries no ETag and is never a 304, whatever If-None-Match says (rule 5)
  Scenario: A not-ready answer carries no ETag either (rule 5)
  Scenario Outline: Other methods and paths get the JSON 404, not a health answer (AC-9)
    (POST /healthz, POST /readyz, PUT /readyz, PATCH /readyz, PATCH /healthz, DELETE /healthz, GET /health, GET /ready)
  Scenario Outline: A trailing slash, other letter case or a query string reaches the same health route
  Scenario: OPTIONS on a health route is the CORS preflight, as on every route
  Scenario: HEAD mirrors GET's status with no body (AC-9)
  Scenario: Draining makes readiness 503 for good while liveness stays 200 and requests are still served (AC-10)
  Scenario: One warn line when readiness is lost, one line when it returns, none per probe (AC-11)
  Scenario: Each instance answers from its own context (AC-12)
  Scenario: The health routes are the only new public routes; every dev-facing surface still needs a token (AC-13)

Feature: QA review of multi-instance PR5 (health-review.feature)
  Scenario Outline: A probe still waiting for its MongoDB ping when the instance stops being ready answers 503, and the log has one warn line (QA-H-1)
```

## Feature: Graceful shutdown on SIGTERM and SIGINT (Backend) — covers NFR-10, F-2

Automated in `qa/backend-tests/features/graceful-shutdown.feature` (`@graceful-shutdown`, all
`@regression`; the in-process scenarios `@multi-instance`, the child-process ones
`@backend-process`; `@smoke` on AC-10; `@edge` on AC-3, AC-5, AC-6, AC-8, the silent socket and the slow lease
hand-back), QA's `graceful-shutdown-review.feature` (`@graceful-shutdown-review`),
`qa/backend-tests/unit/shutdown.test.js`, `unit/shutdownConfig.test.js`, QA's `unit/shutdownReview.test.js` and `unit/shutdownRecheck.test.js` (QA-S-5)
and the `idle()` tests of `unit/accountLeases.test.js`, spec `dev/docs/09-graceful-shutdown-spec.md` AC-1 to AC-13. The
signal scenario of `startup-retry.feature` now expects exit code 0 (spec 09 rule 8).

```gherkin
Feature: Graceful shutdown on SIGTERM and SIGINT (multi-instance PR6)
  Scenario: The first signal makes /readyz 503 at once; during the drain delay every route is still served (AC-1, AC-9)
  Scenario: SIGINT skips the drain delay: the listener closes at once, the rest is the same (AC-9)
  Scenario: A profile write in flight at the signal completes, is announced on another instance and hands its lease back before the exit (AC-2)
  Scenario: Past the listener close, new connections are refused, idle keep-alive connections are closed, and the last answers close theirs (AC-3)
  Scenario: A write in flight at the signal is on the bus before its lease is released, so a third instance gets the account's events in database order (AC-4)
  Scenario: A request stuck past the request wait is cut short with one warning; its lease is released by the close and the exit code is 1 (AC-5)
  Scenario: Step 6 waits for a lease hand-back still being written: the lease is free, with its watermark, before the exit (AC-2, rule 6)
  Scenario Outline: The ceiling ends a stuck shutdown with code 1, and nothing runs after the exit (AC-6)
    (a profile update that never gets past the database; a MongoDB connection that never closes)
  Scenario: A socket connected through the load balancer moves to the other instance by itself and gets its pushes (AC-7)
  Scenario: A socket that never answers the close is dropped after 2 s, with one line, and the exit code stays 0 (AC-7, step 5)
  Scenario Outline: A second signal while the shutdown waits exits at once with code 1 (AC-8)
    (SIGTERM then SIGTERM or SIGINT during the drain delay; SIGINT then SIGINT, SIGTERM then SIGTERM during the request wait)
  Scenario: The shutdown is harmless after the test hooks' context close, and calling it never exits the test process (AC-11)
  Scenario: SIGTERM with the default timings: 503 at once, the listener closes after 5 s, exit 0 with everything handed back (AC-10, AC-9)
  Scenario: SIGINT with the default timings skips the drain delay (AC-9)
  Scenario: A second signal to the real process exits at once with code 1 (AC-8)
  Scenario: With MongoDB unresponsive and a request stuck, the real process still exits with code 1 within its ceiling (AC-6)
  Scenario: Invalid shutdown settings fall back to their defaults with one startup warning each; a drain delay of 0 is skipped (AC-12)
  Scenario: A ceiling below the sum of the bounds is raised to it, with one startup warning (AC-12)
  Scenario: A signal while the first MongoDB connection is retried stops the retry: nothing listens, exit 0 (spec rule 8)

Feature: QA review of multi-instance PR6 (graceful-shutdown-review.feature; unit twin unit/shutdownReview.test.js, QA-S-2)
  Scenario: A request pipelined behind an answer that gets "Connection: close" still gets its own answer (QA-S-1)
  Scenario: A profile write whose client hung up before it reached the account queue is still waited for (QA-S-3)
  Scenario: A signal during the first MongoDB connection attempt exits at once with code 0 (QA-S-4)
    (instance begins draining; its push bus stops)
```

## Cross-cutting / Integration Scenarios — covers FR-4, NFR-3

```gherkin
Feature: End-to-end real-time propagation across layers

  Scenario: A web registration is seen live by a connected mobile client
    Given a mobile client has an active search/WebSocket connection near São Paulo for techs "ReactJS"
    When a developer matching "ReactJS" is registered via the web app near São Paulo
    Then the mobile client should receive the update within 2 seconds

  Scenario: The sign-in profile is used consistently as the source of truth for profile data
    When a developer is registered via web and the same data is later fetched via the mobile search
    Then the name, avatar_url and bio should be identical across both responses
    And they should match the GitHub profile captured when that developer signed in
```

## Exploratory testing charters (session-based, not scripted)

| Charter | Area | Time-box |
|---|---|---|
| Explore the registration form with unexpected input (emoji, extremely long strings, SQL/NoSQL injection-like strings in `techs`; a body `github_username` is ignored since auth slice 2) | Web + Backend | 30 min |
| Explore rapid repeated registrations of the same username (race condition on the `findOne` → `create` check in `DevController.store`) | Backend | 30 min |
| Explore map behavior when panning/zooming rapidly while a search is in flight | Mobile | 30 min |
| Explore WebSocket behavior across app backgrounding/foregrounding and connectivity loss | Mobile | 45 min |
| Explore GitHub sign-in failure modes (rate limit, consent denied, renamed account between sign-in and registration, stale sign-in profile) | Backend + Web | 30 min |
| Explore profile update/delete (auth slice 5): two tabs or devices editing and deleting the same profile, updating with an old token whose sign-in profile is stale, moving a profile out of a watcher's region (stale marker until the next search), and markers on a real device after `dev-updated`/`dev-deleted` | Web + Mobile + Backend | 45 min |
| Explore renamed GitHub logins (auth slice 6, Q10) with two real GitHub test accounts: rename A away, give its login to B, then B signs in (A's profile displaced, nothing of A's reachable, B can register), A signs in under the new login (A's login back); swaps and cycles of logins between three accounts; old tokens on another device during and after the rename; a legacy profile claimed from two browsers at once, and how the mobile map shows a renamed dev | Web + Mobile + Backend | 45 min |
| Explore the health endpoints (multi-instance PR5) behind a real load balancer or orchestrator: two instances, poll `/readyz` while stopping, pausing (`kill -STOP`) and restarting MongoDB, dropping `dev_events` and re-creating it uncapped, and flooding the probes; watch which instance leaves and rejoins the pool, how fast, the `Readiness:` log lines, and that no probe answer reveals anything about the deployment | Backend | 45 min |
| Explore the graceful shutdown (multi-instance PR6) in a real rolling deploy: two instances behind nginx or a Kubernetes Service, the mobile app on a phone and the web client signed in, profile updates in a loop; `docker stop` / `kubectl rollout restart` one instance at a time; watch that `/readyz` takes it out of the pool before connections are refused, that no request fails or answers `profile_busy`, that the phone's map keeps getting pushes after its socket moves, the `Shutdown:` log lines and the exit code; then a grace period shorter than `SHUTDOWN_TIMEOUT_MS` and a paused MongoDB during the stop | Backend + Mobile + Web | 45 min |
