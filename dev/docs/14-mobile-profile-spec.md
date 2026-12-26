# Spec 14: Register and edit your developer profile in the mobile app

Status: delivered (delivery 1 PR #132, `6d29353`, 2026-12-24; delivery 2 PR #133, `61672f3`, 2026-12-25). Decided 2026-12-24. The user's answers are in section 7.

## 1. Problem and value
The mobile app signs in and shows nearby devs, but only the web app can create, update or delete a profile (`03-auth-spec.md` left mobile out of scope). A mobile user without a profile is invisible to others and cannot fix that from the phone.

Value:
- A mobile user can appear on the radar, keep techs and location current, and leave.
- More registered devs means more useful searches for everyone.

## 2. User stories
- US-1 (P1). As a signed-in dev without a profile, I want to register my techs and location from the phone, so that nearby devs can find me.
- US-2 (P1). As a registered dev, I want to edit my techs and location, so that my profile stays accurate.
- US-3 (P1). As a registered dev, I want to delete my profile with a confirmation, so that I stop appearing without doing it by accident.
- US-4 (P2). As a user, I want to know whether I have a profile, and to see my changes on the map and list, so that I trust what others see.
- US-5 (P1). As a screen-reader or large-text user, I want to do all of the above without the map.
- US-6 (P1). As a phone user, I want to add and remove techs one at a time as chips, so that I can edit my list without managing commas.

## 3. Scope
In scope: a "Meu perfil" screen in `dev/mobile/`, its entry points, the tech chips input, the refresh of the map and list after a change, unit tests in `dev/tests/mobile/`, and the QA changes in section 6.

Out of scope:
- Backend, API and web changes. No gap was found: `GET /devs/me`, `POST /devs`, `PUT /devs/me` and `DELETE /devs/me` (`routes.js`, `DevController.js`) cover every story. The native app is not affected by CORS on these requests.
- A username field, or editing name, avatar or bio (they come from the token).
- Tech suggestions or autocomplete, reordering chips, editing a chip in place, and undo after removing one.
- Typing latitude and longitude, address search, or dragging a pin.
- Background or automatic location updates.
- Privacy settings (hide me, approximate location as a setting).
- Offline queueing or caching of profile changes, and automatic retries.
- Highlighting my own marker or row, and changing the GitHub `Profile` WebView.
- New dependencies or native changes.

## 4. Data and behaviour rules
- R1. Identity comes from the token only. No `github_username`, name, avatar or bio is sent.
- R2. Create and update send exactly `techs`, `latitude` and `longitude`. All three are required on update too (no partial update).
- R3. **Adding techs.** A text field plus an "Adicionar" button. The keyboard's return key does the same as the button, keeps the keyboard open and leaves focus in the field.
  - Text is split on commas when it is added, not while typing (`parseStringAsArray` splits on commas, so a tech cannot contain one).
  - Each part is trimmed and empty parts are dropped. Adding blank text does nothing.
  - The typed letter case is kept. No auto-correction or auto-capitalisation.
  - New chips go to the end, in typed order.
- R4. **Duplicates and caps, enforced while adding.**
  - A part identical to an existing chip, or to an earlier part of the same entry, is not added. Comparison is exact and case-sensitive, because search matching is: "reactjs" and "ReactJS" are different techs.
  - At most 30 chips, each at most 50 characters counted as code points.
  - Parts are processed in order. Valid ones are added. Over-long and over-limit parts stay in the field, joined by ", ", with the matching message. Duplicates are dropped from the field.
  - The message clears when the field text or the chip list changes.
- R5. **What is sent.** `techs` is the chips in order, joined into one comma-separated string.
- R6. **Text not yet added at save.** Tapping Salvar or Atualizar first adds it under R3 and R4. If any part is refused as over-long or over-limit, nothing is sent. Duplicates do not block the save.
- R7. **Saved techs.** They prefill as chips in stored order, as stored. Duplicates and over-cap entries (possible in old or web-made data) are not removed silently. Over-cap data blocks saving until I remove chips.
- R8. Latitude and longitude are sent as numbers, within -90..90 and -180..180. An update that does not choose a new location resends the saved coordinates unchanged. A saved profile without valid coordinates counts as having no location.
- R9. **Location source.** A new registration reads the device position automatically. Editing keeps the saved position until I choose another. I can choose "Usar minha localização atual" or "Usar o centro do mapa". The latter is offered only when the map has a region. The form says which source is selected. The position is saved as read, without rounding, and a disclosure says it is visible to others. Nothing is stored until I tap Salvar or Atualizar.
- R10. The device read follows the map screen's rules: same accuracy, 15 s limit, and permission prompt only on a user action or when the registration form first opens. It never overwrites a location I chose meanwhile.
- R11. Profile state comes from `GET /devs/me`:
  - 200 means registered.
  - 404 with `code: "dev_not_found"` means no profile.
  - Anything else means unknown: no banner and no form, only an error with retry. This deliberately differs from the web, which offers registration.
- R12. One profile write at a time. While saving or deleting, all form controls are disabled, including the tech field, "Adicionar" and every chip's remove.
- R13. Answers arriving after sign-out, a session change or leaving the screen are ignored. No unsaved input (chips, field text, location) survives a sign-out. Leaving the screen discards unsaved input without a prompt.
- R14. The server's English `error` and `details` are never shown to the user.

## 5. Acceptance criteria

### US-4: Entry point and profile state
- AC-1. Given I am signed in, when I am on the map screen in any location state (locating, denied, blocked, unavailable, map, list), then the header offers "Meu perfil", and tapping it opens the "Meu perfil" screen. Back returns to the map with its region, search text, results and live subscription unchanged.
- AC-2. Given `GET /devs/me` answers 404 `dev_not_found`, when the map is shown, then a non-blocking banner says "Você ainda não aparece para outros devs." with "Criar perfil" and "Agora não". "Agora não" hides it until the next app launch or sign-in. It covers neither the search field, the toggle, the search error nor the list rows.
- AC-3. Given I have a profile, or its state is unknown, when the map is shown, then there is no banner.
- AC-4. Given the profile is being loaded, when I open "Meu perfil", then "Carregando seu perfil..." is shown and no form.
- AC-5. Given loading fails (network, timeout, 429, 500, or a 404 that is not `dev_not_found`), when I open the screen, then it shows "Não foi possível carregar seu perfil." and "Tentar novamente", and no form. When the retry succeeds, the right form appears.

### US-6: Tech chips
- AC-T1. Given an empty list, when I type "ReactJS" and tap "Adicionar" or press the return key, then one "ReactJS" chip appears, the field is empty, the counter reads "1 de 30 techs", and the keyboard state is unchanged.
- AC-T2. Given I type " ReactJS, ,Go ", when I add it, then the chips "ReactJS" and "Go" appear in that order.
- AC-T3. Given an empty or blank field (or only commas), when I add, then nothing is added and no error appears.
- AC-T4. Given a "ReactJS" chip, when I add "ReactJS", then no chip is added, the field clears and "ReactJS já está na lista." appears. When I add "reactjs", then it is added.
- AC-T5. Given a tech of 51 characters, when I add it, then it is not added, the text stays in the field and the length message appears. A tech of exactly 50 characters is accepted, including multi-code-unit characters.
- AC-T6. Given 29 chips, when I add "A, B", then "A" is added, "B" stays in the field, and the limit message appears. Given 30 chips, any further add is refused the same way.
- AC-T7. Given several chips, when I tap one chip's remove control, then only that chip is removed, the others keep their order, and the counter updates. Tapping the chip's text removes nothing. No confirmation is asked.
- AC-T8. Given text in the field that I have not added, when I tap the save button, then it is added as a chip and included in the request. If it is refused as over-long or over-limit, no request is sent and the message appears.
- AC-T9. Given a saved profile with techs, when the edit form opens, then each tech is a chip in stored order and the field is empty. Given stored data over a cap, then all of it is shown, and saving is refused with the matching message until it is fixed.

### US-1: Register
- AC-6. Given I have no profile and location is allowed, when the form opens, then it shows an empty tech field with "Adicionar", no chips, the counter "0 de 30 techs", my position as the selected location, the disclosure text and "Salvar".
- AC-7. Given at least one tech chip and a location, when I tap "Salvar", then the button reads "Salvando…", and on success the screen switches to edit mode with the saved values, shows "Perfil criado", and the banner is gone.
- AC-8. Given chips "ReactJS" and "Node.js", when saved, then `techs` is one comma-separated string that the server reads as exactly those two, in that order.
- AC-9. Given no chips and no usable text in the field, when I tap the save button, then no request is sent and "Informe pelo menos uma tech." appears by the field.
- AC-10. Given no location is selected, when I tap the save button, then no request is sent and "Defina sua localização antes de salvar." appears.
- AC-11. Given the location permission is denied or blocked, when the form needs my position, then it shows the matching message with "Tentar novamente", or "Abrir configurações" when the system will not ask again. My chips and field text stay. A new registration cannot be saved without a location.
- AC-12. Given I return from the settings after allowing location, when the app becomes active, then the position is read without a new prompt.
- AC-13. Given the position does not arrive within 15 s or location services are off, then "unavailable" is shown with a working retry, and nothing is blocked forever.
- AC-14. Given I already had a profile (created elsewhere), when "Salvar" returns a profile whose techs or location differ from what I sent, then the screen switches to edit mode, keeps my chips and location, and says I already had a profile. If they match, it behaves as AC-7.

### US-2: Edit
- AC-15. Given I have a profile, when the form opens, then the saved techs (AC-T9) and the saved location are prefilled, the button says "Atualizar", "Excluir meu perfil" is shown, and no permission prompt appears.
- AC-16. Given I change only chips, when I tap "Atualizar", then the saved coordinates are resent unchanged, and "Perfil atualizado" is shown. This works with location permission denied.
- AC-17. Given I choose a new location from either source, when I tap "Atualizar", then the new coordinates are saved.
- AC-18. Given my profile was deleted elsewhere, when "Atualizar" answers 404 `dev_not_found`, then the screen switches to registration mode, keeps my chips and location, and says "Seu perfil não existe mais, cadastre-se novamente".

### US-3: Delete
- AC-19. Given I am in edit mode, when I tap "Excluir meu perfil", then an in-screen confirmation appears with "Confirmar exclusão" and "Cancelar", and nothing is sent yet.
- AC-20. Given the confirmation is open, when I tap "Cancelar", then it closes, and nothing is sent or changed.
- AC-21. Given the confirmation is open, when I confirm and get 204, or 404 `dev_not_found`, then the screen shows registration mode with no chips, an empty field and "Perfil excluído", and the banner state updates. Nothing is re-registered without a new tap on "Salvar".
- AC-22. Given the delete fails with anything else, then the confirmation closes, my profile is still shown, and the error from the table below appears.

### Errors (create, update, delete)
- AC-23. Given a write fails with a response in this table, then the app shows that behaviour, keeps my chips, field text and location, re-enables the controls and never retries by itself.

| Answer | Can come from | Behaviour |
|---|---|---|
| 401, any code | all | Session ends, sign-in screen with the existing message. No profile error is shown |
| 400 | create, update | "O servidor recusou os dados. Revise as techs e a localização." |
| 404 `dev_not_found` | update, delete | AC-18, AC-21 |
| 409 `github_username_conflict` | create | Conflict message with a "Sair" button that signs me out. Session is otherwise kept |
| 429 `rate_limited` | update, delete (30 per 15 min) | "Muitas alterações em pouco tempo, tente novamente em alguns minutos." |
| 503 `profile_busy` (`Retry-After: 1`) | all | "Perfil ocupado, tente novamente." A manual retry is available at once. Never signs out |
| No response or timeout | all | "Não foi possível falar com o servidor, verifique sua conexão e tente novamente." |
| 500 or anything else | all | "Não foi possível salvar o perfil, tente novamente." For delete, "Não foi possível excluir o perfil, tente novamente." |

- AC-24. Given I am offline, when I tap save or delete, then the no-response message appears within the app's request timeout, nothing changes on the server or map, and the same tap works once I am back online.
- AC-25. Given a write reached the server but its answer was lost, when I retry, then there is no duplicate profile or dead end: create behaves as AC-14 or AC-7, update saves again, delete behaves as AC-21.
- AC-26. Given a save or delete is in flight, when I tap any control again (including a fast double tap, "Adicionar" or a chip's remove), then only one request is sent and the chips do not change.
- AC-27. Given I leave the screen while a write is in flight, then nothing crashes, and reopening the screen shows the server's state.

### US-4: Map and list reflect my change
- AC-28. Given I have searched, when I save successfully, then an existing entry for me shows the saved values, and the last successful search (same centre and techs) is refreshed silently. I appear if I match it and disappear if I no longer do. The map region and search text do not change.
- AC-29. Given I have not searched yet, when I save, then no search runs.
- AC-30. Given I am on the map or list, when I delete my profile, then my marker and row are removed, even if no live event arrives.
- AC-31. Given the silent refresh fails, then the earlier results stay and the save is still reported as successful. A 401 ends the session as usual.

### US-5: Keyboard and accessibility
- AC-32. Given the keyboard is open, when I am on the form, then the screen scrolls so that every field, chip, message and button is reachable, and one tap on "Adicionar", a chip's remove or the save button works without dismissing the keyboard first.
- AC-33. Given TalkBack or VoiceOver, then every control has a role and label, the inputs are associated with "Techs" and "Localização", disabled and busy states are announced, and the reading order follows the visual order (field, "Adicionar", counter, chips in order, location).
- AC-34. Given a success, error, validation message, location result or the opening of the delete confirmation, then it is announced once, politely. No map gesture is needed.
- AC-35. Given 200% text size on a 320 pt wide screen, then chips wrap onto further lines, a 50-character chip wraps its own text without truncation, each remove control stays on screen, and no other text or action is clipped or unreachable, including "Meu perfil" and "Sair" in the header (the username may truncate). *Note (spec 16, `dev/docs/16-map-screen-usability-spec.md` R3, R7 to R9, 2026-12-25): the header's texts are capped at 1.5x; above font scale 1.3 the header shows no username, and "Meu perfil" says "Conectado como <login>" (`profile-signed-in-as`) at every size.*
- AC-36. Touch targets are at least 44x44 pt, including each chip's remove control. Neighbouring targets do not overlap.
- AC-38. Given a screen reader, then each chip is one stop, with role button and label "Remover <tech>".
- AC-39. Given I add or remove techs, then there is one polite announcement per action, using the texts in section 8. When one add has both accepted and refused parts, it says what was added and why the rest was not. Reaching 30 is announced.
- AC-40. Given a screen reader and I remove a chip, then focus moves to the next chip, else the previous one, else the tech field. It is never lost to the top of the screen.

### General
- AC-37. The PR touches no backend or web code, adds no dependency or native change, and existing mobile tests and flows still pass. Note (delivery 1, user decision 2026-12-24, Q5): `dev/mobile` now declares `@react-navigation/elements` (`^2.9.45`), which native-stack already installed at that version, for the stack header's height (AC-32 on Android); no new code is installed, so "no dependency" holds in substance.

## 6. QA plan

### 6.1 Unit (Jest, `dev/tests/mobile/`)
- Cover AC-1 to AC-31, AC-T1 to AC-T9, and the roles, labels, announcements and focus requests of AC-33, AC-34 and AC-38 to AC-40, with API, location and map mocked.
- Chips: comma splitting, trimming, exact and case-variant duplicates, the 30 and 50 boundaries (with multi-code-unit characters), mixed accepted and refused parts, pending text at save, removal from the middle, names such as "C++", "C#" and "Node.js", stored duplicates and over-cap data.
- Include every row of the AC-23 table, a double tap, and a late answer after unmount or sign-out.
- 409, 429, 503 and 500 are verified here only.

### 6.2 Detox (new `qa/mobile-tests/e2e/profile.feature`, iOS and Android)
1. `@smoke @P1` Add a tech with the button, register from the device location, then find myself in the list after a search.
2. `@P1` Add one chip with the return key and remove another, update: the list reflects it (I drop out of a search I no longer match).
3. `@P1` Delete with confirmation: my row is gone and the banner returns.
4. `@P2` Cancel the delete confirmation: the profile stays.
5. `@P2` No techs: nothing is sent.
6. `@P2` Profile deleted elsewhere, then "Atualizar": registration mode with chips kept.
7. `@P2` Comma-separated entry becomes several chips, and a duplicate is refused.

Each scenario starts from a known profile state (reset, then seed if needed). Verify presence through `nearby-item-<_id>`, never Android markers (BUG-017). Check a chip's text along with its index testID.

### 6.3 Maestro
- `09-profile-register.yaml`: banner, "Criar perfil", add a tech, save, find myself in the list.
- `10-profile-edit-delete.yaml`: seeded profile, "Meu perfil", remove and add a chip, update, delete and confirm.
- Extend the permission-denied coverage (`03`): "Meu perfil" opens and explains that location is needed.
- Flows `01`, `02`, `07` and `08` run as a user without a profile, so the banner will be visible. They must pass with it.

### 6.4 Cannot be verified on a simulator or emulator
- Return-key behaviour, composing text and autocorrect on real and third-party keyboards.
- Spoken TalkBack and VoiceOver passes, including focus after removing a chip (Accessibility Inspector only approximates them).
- Real GPS accuracy, a cold fix indoors, and the Android "turn on location" dialog.
- Real network loss and flaky mobile data.
- Android markers for my own profile (BUG-016, BUG-017).
- Android E2E may have to run on a bigger machine or CI. Mark it pending rather than assumed.

### 6.5 Docs
Add the requirements and scenarios to `qa/docs/01` to `03`, update `CLAUDE.md` client responsibilities, and point the out-of-scope line in `03-auth-spec.md` to this spec.

## 7. User decisions (2026-12-24)

| Question | Options offered | Answer |
|---|---|---|
| Q1. Where does the profile location come from? | A (recommended): device position by default plus "Usar o centro do mapa". B: device position only. C: map centre only | **A** |
| Q2. How do users discover the profile screen? | A (recommended): "Meu perfil" in the header plus a dismissible banner when there is no profile. B: header button only. C: open the form after sign-in when there is no profile | **A** |
| Q3. How precise is the saved location? | A (recommended): as read, with a disclosure text. B: rounded to about 100 m. C: rounded to about 1 km | **A** |
| Q4. How are techs entered? | A (recommended): one comma-separated text field, as on the web. B: one at a time as removable chips | **B** |
| Q5 (during delivery 1). May `dev/mobile` declare `@react-navigation/elements`, already installed (2.9.45) by native-stack, to keep "Salvar" above the Android keyboard (QA-MP1-5)? | A (recommended): yes, declare it. B: no | **A** |

Defaults set by this spec, not asked: the duplicate and cap handling (R4), adding pending text at save (R6), and keeping stored duplicates (R7).

## 8. UI text (pt-BR) and testIDs

| Element | Text | testID |
|---|---|---|
| Header button | Meu perfil | `my-profile-button` |
| Screen and title | Meu perfil | `my-profile-screen` |
| Banner | Você ainda não aparece para outros devs. | `profile-banner` |
| Banner actions | Criar perfil / Agora não | `profile-banner-create` / `profile-banner-dismiss` |
| Loading | Carregando seu perfil... | `profile-loading` |
| Load error | Não foi possível carregar seu perfil. | `profile-load-error` |
| Load retry | Tentar novamente | `profile-load-retry` |
| Techs label | Techs | |
| Tech field, placeholder | Ex.: ReactJS | `profile-tech-input` |
| Add button (accessible label "Adicionar tech") | Adicionar | `profile-tech-add` |
| Techs help | Adicione uma tech por vez. Até 30, com até 50 caracteres cada. | |
| Counter | {n} de 30 techs | `profile-tech-count` |
| Chip container | | `profile-tech-list` |
| Chip | the tech | `profile-tech-chip-<index>` |
| Chip remove (label "Remover <tech>") | × | `profile-tech-remove-<index>` |
| Announcement, one added | <tech> adicionada. {n} de 30 techs. | |
| Announcement, several added | {k} techs adicionadas. {n} de 30 techs. | |
| Announcement, removed | <tech> removida. {n} de 30 techs. | |
| Announcement, limit reached | Limite de 30 techs atingido. | |
| Duplicate | <tech> já está na lista. (several: Techs repetidas não foram adicionadas.) | `profile-techs-error` |
| Validation, none | Informe pelo menos uma tech. | `profile-techs-error` |
| Validation, count | Informe no máximo 30 techs. | `profile-techs-error` |
| Validation, length | Cada tech pode ter no máximo 50 caracteres. | `profile-techs-error` |
| Location label | Localização | |
| Selected location | Sua posição atual / Centro do mapa / Localização salva, followed by the coordinates | `profile-location-value` |
| Location actions | Usar minha localização atual / Usar o centro do mapa | `profile-location-device` / `profile-location-map` |
| Disclosure | Sua localização fica visível para outros devs conectados ao DevRadar. | `profile-location-disclosure` |
| Reading position | Obtendo sua localização… | `profile-location-loading` |
| Denied | Permita o acesso à localização para usar sua posição atual. | `profile-location-error` |
| Blocked | A localização está bloqueada para o DevRadar. Ative-a nas configurações do aparelho. | `profile-location-error` |
| Unavailable | Não foi possível obter sua localização. Verifique se ela está ativada e tente novamente | `profile-location-error` |
| Location error actions | Tentar novamente / Abrir configurações | `profile-location-retry` / `profile-open-settings` |
| Validation, location | Defina sua localização antes de salvar. | `profile-location-error` |
| Save (create / edit) | Salvar / Atualizar; busy: Salvando… | `profile-save` |
| Delete | Excluir meu perfil | `profile-delete` |
| Confirmation | Excluir seu perfil do DevRadar? Ele deixa de aparecer para outros devs. | `profile-delete-confirmation` |
| Confirmation actions | Confirmar exclusão (busy: Excluindo…) / Cancelar | `profile-delete-confirm` / `profile-delete-cancel` |
| Success | Perfil criado / Perfil atualizado / Perfil excluído | `profile-notice` |
| Already registered | Você já tinha um perfil. Seus dados continuam no formulário: toque em "Atualizar" para salvar. | `profile-notice` |
| Gone elsewhere | Seu perfil não existe mais, cadastre-se novamente | `profile-error` |
| Conflict | O DevRadar associa este login do GitHub a outra conta. Saia e entre novamente. | `profile-error` |
| Conflict action | Sair | `profile-conflict-sign-out` |
| Request errors | As in AC-23 | `profile-error` |

`<index>` is the chip's zero-based position in the current list. It is safe for any tech text (spaces, symbols, duplicates) and predictable in tests. It shifts after a removal, so tests read the chip's text or label too.

## 9. Risks
- **Chips are more UI and accessibility work** than the web's single field: wrapping, focus after removal, announcements and keyboard handling, mostly verifiable only by hand.
- **Mobile and web input differ.** Mobile refuses exact duplicates; the web and server accept them.
- **Tech matching is case-sensitive.** "reactjs" does not match "ReactJS", and both can be added.
- **Privacy.** A precise position, often home, is visible to every signed-in user. Mitigation: disclosure text, the map-centre option and delete.
- **No location permission means no map and no registration.** The header entry keeps edit and delete reachable.
- **Header crowding.** The title, username, "Meu perfil" and "Sair" may not fit with large text (AC-35).
- **The silent refresh reopens the live subscription.** It must not move the map, duplicate entries or announce a result count.
- **Banner overlap.** The map screen already has three overlays, and the iOS keyboard stays open after a search.
- **E2E flakiness** on the 8 GB Mac, plus BUG-016 and BUG-017 on Android.

## 10. Notes for DEV (constraints)
- `Profile` is already the GitHub WebView route. Use a distinct route name.
- Keep the map screen's existing behaviour, testIDs and announcements. It stays mounted while "Meu perfil" is open.
- Reuse the session and 401 handling and the existing location rules. Do not create a second sign-out path.
- A 404 is "no profile" only with `code: "dev_not_found"`.
- Index testIDs are for tests. Chip identity on screen must stay correct when a middle chip is removed, duplicates included.
- The banner, the screen and the map must agree on the profile state after every create or delete, and it resets on sign-out or account change.
- The comment in `services/authErrors.js` saying the app makes no profile writes will become false.
- No new dependency or native change without asking first.
- Suggested delivery: (1) entry point, chips, create and edit, (2) delete, banner and map refresh. Each with its tests.
