Feature: QA review of the web ESLint change: profile state follows a session switch at once
  As a developer whose browser tab follows a sign-in made in another tab
  I want the tab to show only the new user's own profile, input and messages
  So that I never see, or act on, the previous user's profile under the new user's name

  # chore/web-eslint moved App.jsx's profile/draft/error/notice reset on a session change from a
  # useEffect into render (a `profileSession` state compared while rendering), for the
  # react-hooks/set-state-in-effect rule. With the effect (main at d31f7cb), the first render of
  # the new session still held the previous session's state: React committed "alice" over
  # gaearon's update form ("Atualizar", his techs) and his "Perfil atualizado" notice, and the
  # effect removed them in the same task (so it was not painted, but DevForm mounted with
  # gaearon's profile). This scenario fails on main and passes at 6d634f5. The other multi-tab
  # scenarios (auth-review.feature) sign out first, and the signed-out view resets everything, so
  # they never reach this path: here the other tab replaces the stored token directly, as a
  # completed sign-in in that tab does (saveToken). The first tab records every element added or
  # removed (MutationObserver records), so one stale render fails the scenario.

  @edge @regression @P2
  Scenario: Following another tab's sign-in as someone else never shows the previous user's profile or notice
    Given the browser grants geolocation permission at latitude "-23.5505" and longitude "-46.6333"
    And the backend has no registered developers
    And the backend has a developer "gaearon" with techs "ReactJS" at latitude "-23.5505" and longitude "-46.6333"
    And I am signed in with GitHub as "gaearon"
    And I change techs to "Elixir, Go", latitude to "-22.9068" and longitude to "-43.1729" and update
    And I should see the status "Perfil atualizado"
    And the first tab records every state it shows
    When another tab stores a session for "alice" without signing out first
    Then the first tab should eventually show "alice" with an empty registration form and no status
    And the first tab should never have shown "alice" with gaearon's profile or notice
    And the first tab should have logged no React errors
