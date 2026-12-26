Feature: The map screen at the largest text size

  # Spec dev/docs/16-map-screen-usability-spec.md 6.2 items 3 and 4. "Largest text" is Android font
  # scale 2.0 (Pixel 6a emulator) and iOS accessibility-extra-extra-extra-large (AX5, iPhone 17
  # simulator). It is a device setting: the steps set it before the app's launch and always put
  # the original back after the feature (afterAll, also when a scenario failed; README.md "Emulator
  # settings" for a run that was killed). The app starts signed in as the E2E user (an E2E build takes
  # the session token from its launch arguments) on the map at -23.5505, -46.6333, against the E2E
  # backend (the real backend with an ephemeral MongoDB), with no profile of its own: the no-profile
  # banner is shown. Rows are checked through the list view (`nearby-item-<_id>`, both platforms,
  # BUG-017). The steps log the measured heights (banner, map area, list) and take screenshots for the
  # PR; the visual judgement (whole words, no clipped letters) stays a person's (spec 6.4).

  @P1 @large-text
  Scenario: At the largest text the banner's actions and a row's profile action can be reached
    Given the largest text size is set on the device
    And a developer matching "ReactJS" exists within 10km
    And the app is signed in with the nearby devs list open
    Then the no-profile banner takes at most 40% of the map screen
    And the banner's "Criar perfil" and "Agora não" can be reached
    When I enter "ReactJS" in the search field and tap search
    Then the list shows at least 200 points of rows
    And the developer's profile action can be reached by scrolling the list
    When I tap the row's profile action
    Then the app should navigate to the Profile screen

  @P1 @large-text
  Scenario: At the largest text "Meu perfil" shows the login and "Sair" signs out
    Given the largest text size is set on the device
    And the app is signed in on the map
    Then the header shows "DevRadar", "Meu perfil" and "Sair" without the username
    When I tap "Agora não" in the banner
    Then the no-profile banner is not shown
    When I tap "Meu perfil" in the header
    Then "Meu perfil" says "Conectado como e2e-mobile-user"
    When I go back to the map
    And I tap "Sair" in the header
    Then the sign-in screen should show "Entrar com GitHub"
