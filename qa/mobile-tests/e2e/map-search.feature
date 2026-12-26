Feature: Search and view developers on the map

  # The map is only shown with a session (auth slice 4, US-7). These scenarios start the app
  # already signed in: an E2E build (EXPO_PUBLIC_E2E=1) takes a session token minted for the E2E
  # backend from its launch arguments (dev/mobile/src/services/e2eLaunchSession.js). The E2E
  # backend is the real backend with an ephemeral MongoDB (e2e/support/e2e-backend.js). The device
  # is at -23.5505, -46.6333; "nearby" developers are seeded about 1.5 km away.
  #
  # @markers: the scenarios that look at map markers and callouts. On Android they are not run
  # (map-search.steps.js tag filter, unless E2E_ANDROID_MARKERS=1): Google Maps draws markers and
  # info windows itself, so they are no views Detox (Espresso) can find, and on 2026-12-08 no marker
  # showed at all with the E2E build's placeholder Maps key (BUG-016). iOS runs them.
  #
  # @nearby-list: the same searches through the map screen's list view ("Ver lista",
  # dev/docs/12-nearby-list-spec.md). Its rows are real views on both platforms, so these run on
  # Android and iOS: the BUG-017 mitigation (marker visibility itself stays iOS only). Each one
  # opens the list before searching (spec 6.2), so its own search fills the list.

  @smoke @P1
  Scenario: Without a session token the app shows the sign-in screen
    Given the app is launched without a session token
    Then the sign-in screen should show "Entrar com GitHub"
    And the map should not be shown

  @smoke @P2
  Scenario: App centers the map on the current device location
    Given location permission is granted
    When the app launches signed in
    Then the map should be centered on the device's current coordinates
    And the signed-in user's GitHub login should be shown

  @smoke @P1 @markers
  Scenario: Searching by tech shows matching nearby developers as markers
    Given developers matching "ReactJS" exist within 10km
    And the app is signed in on the map
    When I enter "ReactJS" in the search field and tap search
    Then markers for the matching developers should appear on the map

  @P2 @markers
  Scenario: Tapping a marker shows the developer's callout details
    Given a developer marker is visible on the map
    When I tap the marker
    Then a callout should display the developer's name, bio and techs

  @P2 @markers
  Scenario: Tapping the callout opens the GitHub profile
    Given a developer's callout is open
    When I tap the callout
    Then the app should navigate to the Profile screen
    And the Profile screen should load the developer's GitHub profile in a WebView

  @integration @P1 @markers
  Scenario: A live "new-dev" event adds a marker without re-searching
    Given I have an active search for techs "ReactJS" centered on my region
    When a new developer matching "ReactJS" registers within 10km
    Then a new marker should appear on the map without me tapping search again

  @smoke @P1 @nearby-list
  Scenario: Searching by tech shows matching nearby developers in the list
    Given developers matching "ReactJS" exist within 10km
    And the app is signed in with the nearby devs list open
    When I enter "ReactJS" in the search field and tap search
    Then rows for the matching developers should appear in the list

  @P2 @nearby-list
  Scenario: A list row shows the developer's name and techs
    Given a developer matching "ReactJS" is in the nearby devs list
    Then the row should show the developer's name and techs

  @P2 @nearby-list
  Scenario: Tapping a row's profile action opens the GitHub profile
    Given a developer matching "ReactJS" is in the nearby devs list
    When I tap the row's profile action
    Then the app should navigate to the Profile screen
    And the Profile screen should load the developer's GitHub profile in a WebView

  @integration @P1 @nearby-list
  Scenario: A live "new-dev" event adds a row without re-searching
    Given I have an active search for techs "ReactJS" from the nearby devs list
    When a new developer matching "ReactJS" registers within 10km
    Then a new row should appear in the list without me tapping search again

  @P2 @nearby-list
  Scenario: The list says so when no developer matches
    Given a developer matching "ReactJS" exists within 10km
    And the app is signed in with the nearby devs list open
    Then the list should say that no developer was found
    When I enter "Cobol" in the search field and tap search
    Then the list should still say that no developer was found

  @P2 @nearby-list
  Scenario: A developer whose GitHub login was displaced has no profile action
    Given a developer with a displaced GitHub login and techs "ReactJS" exists within 10km
    And the app is signed in with the nearby devs list open
    When I enter "ReactJS" in the search field and tap search
    Then the developer's row should say "Perfil do GitHub indisponível"
    And the row should have no profile action

  # Spec dev/docs/16-map-screen-usability-spec.md 6.2 items 1 and 2: an empty search sends nothing
  # and asks for a tech (its own text, not the server's 400 "Não foi possível buscar devs"), and the
  # keyboard's search key searches as the button does, closing the keyboard.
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
    Given a developer matching "ReactJS" exists within 10km
    And the app is signed in with the nearby devs list open
    When I type "ReactJS" in the search field and press the keyboard's search key
    Then the developer's row should appear in the list
    When I tap the row's profile action once
    Then the app should navigate to the Profile screen

  @edge @P2
  Scenario: Location permission denied
    Given location permission is denied
    When the app launches signed in
    Then the app should not crash
    And the app should explain that location is needed, with a retry
