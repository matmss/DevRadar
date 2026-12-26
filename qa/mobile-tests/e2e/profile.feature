Feature: Register and edit my profile from the app ("Meu perfil")

  # Spec dev/docs/14-mobile-profile-spec.md 6.2, items 1 to 7 (delete and the no-profile banner since
  # delivery 2). The app starts signed in as the E2E user (an E2E build takes
  # the session token from its launch arguments) on the map, at -23.5505, -46.6333, against the E2E
  # backend (the real backend with an ephemeral MongoDB, e2e/support/e2e-backend.js). Each scenario
  # starts from a known profile state: the backend is emptied, then my profile is seeded if needed.
  #
  # Presence on the map is checked through the list view's rows `nearby-item-<_id>` (Android and
  # iOS), never Android markers (BUG-017). A chip is checked by its index testID together with its
  # text and its remove control's label ("Remover <tech>"). The banner is checked for existence, not
  # visibility: it sits at the bottom of the map screen, where the iOS keyboard could cover it (since
  # spec 16 the app closes the keyboard when a search starts; the check stays an existence check).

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
    Given I have a profile with the techs "ReactJS, Go"
    And a developer matching "ReactJS" exists within 10km
    And the app is signed in on the map
    When I open "Meu perfil"
    Then the chips are "ReactJS, Go"
    When I add the tech "Rust" with the return key
    And I remove the chip "ReactJS"
    Then the chips are "Go, Rust"
    When I tap the save button
    Then the profile screen says "Perfil atualizado"
    And my profile is stored with the techs "Go, Rust" at the device location
    When I go back to the map and search "ReactJS" in the nearby devs list
    Then the other developer's row appears in the list
    And my row is not in the list
    When I search "Rust"
    Then my row appears in the list

  @P1 @profile
  Scenario: Deleting my profile with the confirmation removes my row and brings the banner back
    Given I have a profile with the techs "ReactJS"
    And a developer matching "ReactJS" exists within 10km
    And the app is signed in on the map
    When I search "ReactJS" in the nearby devs list
    Then my row appears in the list
    And the no-profile banner is not shown
    When I open "Meu perfil"
    And I tap "Excluir meu perfil"
    Then the delete confirmation is shown
    And I still have a profile
    When I confirm the delete
    Then the profile screen says "Perfil excluído"
    And the save button reads "Salvar"
    And the chips are ""
    And I still have no profile
    When I go back to the map
    Then the other developer's row appears in the list
    And my former row is not in the list
    And the no-profile banner is shown

  @P2 @profile
  Scenario: Cancelling the delete confirmation keeps my profile
    Given I have a profile with the techs "ReactJS"
    And the app is signed in on the map
    When I open "Meu perfil"
    And I tap "Excluir meu perfil"
    Then the delete confirmation is shown
    When I cancel the delete
    Then the delete confirmation is not shown
    And the save button reads "Atualizar"
    And the chips are "ReactJS"
    And my profile is stored with the techs "ReactJS" at the device location

  @P2 @profile
  Scenario: Saving without techs sends nothing
    Given I have no profile
    And the app is signed in on the map
    When I open "Meu perfil"
    And I tap the save button
    Then the profile screen says "Informe pelo menos uma tech."
    And I still have no profile

  @P2 @profile
  Scenario: A profile deleted elsewhere turns "Atualizar" into registration with my chips kept
    Given I have a profile with the techs "ReactJS"
    And the app is signed in on the map
    When I open "Meu perfil"
    And my profile is deleted elsewhere
    And I add the tech "Go" with the "Adicionar" button
    And I tap the save button
    Then the profile screen says "Seu perfil não existe mais, cadastre-se novamente"
    And the save button reads "Salvar"
    And the chips are "ReactJS, Go"
    And I still have no profile

  @P2 @profile
  Scenario: A comma-separated entry becomes several chips and a duplicate is refused
    Given I have no profile
    And the app is signed in on the map
    When I open "Meu perfil"
    And I add the tech "ReactJS, Go, Node.js" with the "Adicionar" button
    Then the chips are "ReactJS, Go, Node.js"
    When I add the tech "Go" with the "Adicionar" button
    Then the profile screen says "Go já está na lista."
    And the chips are "ReactJS, Go, Node.js"
    And the tech field is empty
