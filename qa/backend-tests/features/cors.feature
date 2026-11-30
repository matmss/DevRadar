Feature: Cross-origin access is limited to the DevRadar clients (BUG-006)
  As the DevRadar API
  I want only the DevRadar web clients to call me from a browser
  So that arbitrary websites can't read or write developer data through a visitor's browser

  # Default allow-list (no CORS_ORIGINS set): http://localhost:3000, http://127.0.0.1:3000 (the
  # Vite web dev server's printed origin) and http://localhost:8081.
  # Since auth slice 4 reads and the socket also need a session token; these scenarios sign in,
  # so they only exercise the origin check. read-auth.feature checks that a 401 still carries
  # the CORS header for an allowed origin.

  Background:
    Given I am signed in as "gaearon"

  @regression @P2
  Scenario: The web app's origin is allowed
    When I request the list of all developers from origin "http://localhost:3000"
    Then the response should allow origin "http://localhost:3000"

  @regression @edge @P2
  Scenario: An unknown origin is not allowed
    When I request the list of all developers from origin "https://evil.example"
    Then the response should not allow any origin

  @regression @edge @P2
  Scenario: A preflight for a registration from an unknown origin is not allowed
    When a browser at origin "https://evil.example" sends a preflight for "POST" "/devs"
    Then the response should not allow any origin

  @regression @P2
  Scenario: Requests without an Origin header (native mobile app) are still served
    When I request the list of all developers
    Then the response status should be 200

  # A valid session token does not get a disallowed origin past allowRequest.
  @integration @regression @edge @P2
  Scenario: A WebSocket handshake from an unknown browser origin is rejected
    When a signed-in browser client at origin "https://evil.example" connects via WebSocket watching techs "ReactJS"
    Then that WebSocket connection should be refused

  @integration @regression @P2
  Scenario: A WebSocket handshake from the web app's origin is accepted
    When a signed-in browser client at origin "http://localhost:3000" connects via WebSocket watching techs "ReactJS"
    Then that WebSocket connection should be accepted

  # QA-MI2-1 follow-up: the Socket.io check also accepts the backend's own origin (what React
  # Native's WebSocket sends, mi-pr2-review.feature), and nothing more.
  @integration @regression @edge @P2
  Scenario: A polling handshake from an unknown browser origin is rejected
    When a signed-in browser client at origin "https://evil.example" connects via polling watching techs "ReactJS"
    Then that WebSocket connection should be refused

  @integration @regression @edge @P2
  Scenario: A WebSocket handshake whose Origin names the backend's host on another port is rejected
    When a signed-in client connects via WebSocket with the backend's own origin on another port
    Then that WebSocket connection should be refused

  @integration @regression @P2
  Scenario: Behind a trusted proxy, the backend's public origin from X-Forwarded-Host is accepted
    Given the backend runs with TRUST_PROXY "1"
    When a signed-in client connects via WebSocket with origin "https://api.devradar.example" and X-Forwarded-Host "api.devradar.example"
    Then that WebSocket connection should be accepted

  @integration @regression @edge @P2
  Scenario: X-Forwarded-Host from a peer the trust proxy setting does not trust is ignored
    Given the backend runs with TRUST_PROXY "10.0.0.0/8"
    When a signed-in client connects via WebSocket with origin "https://api.devradar.example" and X-Forwarded-Host "api.devradar.example"
    Then that WebSocket connection should be refused

  @integration @regression @edge @P2
  Scenario: Without a trusted proxy, an Origin matching only X-Forwarded-Host is rejected
    When a signed-in client connects via WebSocket with origin "https://api.devradar.example" and X-Forwarded-Host "api.devradar.example"
    Then that WebSocket connection should be refused
