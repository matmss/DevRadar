// Test data for the Maestro flows, over HTTP to the E2E backend that scripts/maestro.js starts
// (its harness-only /__test__ routes and the real POST /devs). Maestro runs this in its own
// JavaScript engine (runScript, `http` and `json` built-ins), with these env variables:
//   BACKEND_URL  ${MAESTRO_E2E_BACKEND_URL}
//   ACTION       reset | seed | register | own-profile
//                  seed:        store a developer owned by LOGIN's GitHub account (/__test__/seed-dev)
//                  register:    register LOGIN through POST /devs, signed in as LOGIN (pushes new-dev)
//                  own-profile: LOGIN's own profile through GET /devs/me (fails without one); its
//                               _id in output.ownDevId, its techs (comma-separated) in output.ownTechs
//   LOGIN, TECHS (comma-separated), LATITUDE, LONGITUDE   for seed and register (LOGIN for own-profile)
// It never reads or prints the app's session token.

function post(path, body, headers) {
  var allHeaders = { 'Content-Type': 'application/json' };
  for (var key in headers || {}) allHeaders[key] = headers[key];
  var response = http.post(BACKEND_URL + path, { headers: allHeaders, body: JSON.stringify(body || {}) });
  if (!response.ok) throw new Error('POST ' + path + ' answered ' + response.status);
  return response.body ? json(response.body) : null;
}

function sessionFor(login) {
  return post('/__test__/session', { login: login });
}

if (ACTION === 'reset') {
  post('/__test__/reset');
} else if (ACTION === 'seed') {
  var account = sessionFor(LOGIN);
  post('/__test__/seed-dev', {
    github_username: LOGIN,
    github_id: account.github_id,
    name: 'E2E ' + LOGIN,
    techs: TECHS,
    latitude: Number(LATITUDE),
    longitude: Number(LONGITUDE),
  });
} else if (ACTION === 'register') {
  var session = sessionFor(LOGIN);
  var dev = post('/devs', { techs: TECHS, latitude: Number(LATITUDE), longitude: Number(LONGITUDE) }, {
    Authorization: 'Bearer ' + session.token,
  });
  output.registeredDevId = dev._id;
} else if (ACTION === 'own-profile') {
  var own = sessionFor(LOGIN);
  var response = http.get(BACKEND_URL + '/devs/me', { headers: { Authorization: 'Bearer ' + own.token } });
  if (!response.ok) throw new Error('GET /devs/me answered ' + response.status);
  var profile = json(response.body);
  output.ownDevId = profile._id;
  output.ownTechs = profile.techs.join(',');
} else {
  throw new Error('Unknown ACTION ' + ACTION);
}
