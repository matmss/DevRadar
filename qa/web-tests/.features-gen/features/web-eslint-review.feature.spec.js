// Generated from: features/web-eslint-review.feature
import { test } from "playwright-bdd";

test.describe('QA review of the web ESLint change: profile state follows a session switch at once', () => {

  test('Following another tab\'s sign-in as someone else never shows the previous user\'s profile or notice', { tag: ['@edge', '@regression', '@P2'] }, async ({ Given, When, Then, And, context, page }) => { 
    await Given('the browser grants geolocation permission at latitude "-23.5505" and longitude "-46.6333"', null, { context }); 
    await And('the backend has no registered developers'); 
    await And('the backend has a developer "gaearon" with techs "ReactJS" at latitude "-23.5505" and longitude "-46.6333"'); 
    await And('I am signed in with GitHub as "gaearon"', null, { context, page }); 
    await And('I change techs to "Elixir, Go", latitude to "-22.9068" and longitude to "-43.1729" and update', null, { page }); 
    await And('I should see the status "Perfil atualizado"', null, { page }); 
    await And('the first tab records every state it shows', null, { context, page }); 
    await When('another tab stores a session for "alice" without signing out first', null, { context }); 
    await Then('the first tab should eventually show "alice" with an empty registration form and no status', null, { page }); 
    await And('the first tab should never have shown "alice" with gaearon\'s profile or notice', null, { page }); 
    await And('the first tab should have logged no React errors', null, { context }); 
  });

});

// == technical section ==

test.beforeEach('BeforeEach Hooks', ({ $runScenarioHooks, context }) => $runScenarioHooks('before', { context }));
test.afterEach('AfterEach Hooks', ({ $runScenarioHooks, context }) => $runScenarioHooks('after', { context }));

test.use({
  $test: [({}, use) => use(test), { scope: 'test', box: true }],
  $uri: [({}, use) => use('features/web-eslint-review.feature'), { scope: 'test', box: true }],
  $bddFileData: [({}, use) => use(bddFileData), { scope: "test", box: true }],
});

const bddFileData = [ // bdd-data-start
  {"pwTestLine":6,"pickleLine":19,"tags":["@edge","@regression","@P2"],"steps":[{"pwStepLine":7,"gherkinStepLine":20,"keywordType":"Context","textWithKeyword":"Given the browser grants geolocation permission at latitude \"-23.5505\" and longitude \"-46.6333\"","stepMatchArguments":[{"group":{"start":54,"value":"\"-23.5505\"","children":[{"start":55,"value":"-23.5505","children":[{}]},{"children":[{}]}]},"parameterTypeName":"string"},{"group":{"start":79,"value":"\"-46.6333\"","children":[{"start":80,"value":"-46.6333","children":[{}]},{"children":[{}]}]},"parameterTypeName":"string"}]},{"pwStepLine":8,"gherkinStepLine":21,"keywordType":"Context","textWithKeyword":"And the backend has no registered developers","stepMatchArguments":[]},{"pwStepLine":9,"gherkinStepLine":22,"keywordType":"Context","textWithKeyword":"And the backend has a developer \"gaearon\" with techs \"ReactJS\" at latitude \"-23.5505\" and longitude \"-46.6333\"","stepMatchArguments":[{"group":{"start":28,"value":"\"gaearon\"","children":[{"start":29,"value":"gaearon","children":[{}]},{"children":[{}]}]},"parameterTypeName":"string"},{"group":{"start":49,"value":"\"ReactJS\"","children":[{"start":50,"value":"ReactJS","children":[{}]},{"children":[{}]}]},"parameterTypeName":"string"},{"group":{"start":71,"value":"\"-23.5505\"","children":[{"start":72,"value":"-23.5505","children":[{}]},{"children":[{}]}]},"parameterTypeName":"string"},{"group":{"start":96,"value":"\"-46.6333\"","children":[{"start":97,"value":"-46.6333","children":[{}]},{"children":[{}]}]},"parameterTypeName":"string"}]},{"pwStepLine":10,"gherkinStepLine":23,"keywordType":"Context","textWithKeyword":"And I am signed in with GitHub as \"gaearon\"","stepMatchArguments":[{"group":{"start":30,"value":"\"gaearon\"","children":[{"start":31,"value":"gaearon","children":[{}]},{"children":[{}]}]},"parameterTypeName":"string"}]},{"pwStepLine":11,"gherkinStepLine":24,"keywordType":"Context","textWithKeyword":"And I change techs to \"Elixir, Go\", latitude to \"-22.9068\" and longitude to \"-43.1729\" and update","stepMatchArguments":[{"group":{"start":18,"value":"\"Elixir, Go\"","children":[{"start":19,"value":"Elixir, Go","children":[{}]},{"children":[{}]}]},"parameterTypeName":"string"},{"group":{"start":44,"value":"\"-22.9068\"","children":[{"start":45,"value":"-22.9068","children":[{}]},{"children":[{}]}]},"parameterTypeName":"string"},{"group":{"start":72,"value":"\"-43.1729\"","children":[{"start":73,"value":"-43.1729","children":[{}]},{"children":[{}]}]},"parameterTypeName":"string"}]},{"pwStepLine":12,"gherkinStepLine":25,"keywordType":"Context","textWithKeyword":"And I should see the status \"Perfil atualizado\"","stepMatchArguments":[{"group":{"start":24,"value":"\"Perfil atualizado\"","children":[{"start":25,"value":"Perfil atualizado","children":[{}]},{"children":[{}]}]},"parameterTypeName":"string"}]},{"pwStepLine":13,"gherkinStepLine":26,"keywordType":"Context","textWithKeyword":"And the first tab records every state it shows","stepMatchArguments":[]},{"pwStepLine":14,"gherkinStepLine":27,"keywordType":"Action","textWithKeyword":"When another tab stores a session for \"alice\" without signing out first","stepMatchArguments":[{"group":{"start":33,"value":"\"alice\"","children":[{"start":34,"value":"alice","children":[{}]},{"children":[{}]}]},"parameterTypeName":"string"}]},{"pwStepLine":15,"gherkinStepLine":28,"keywordType":"Outcome","textWithKeyword":"Then the first tab should eventually show \"alice\" with an empty registration form and no status","stepMatchArguments":[{"group":{"start":37,"value":"\"alice\"","children":[{"start":38,"value":"alice","children":[{}]},{"children":[{}]}]},"parameterTypeName":"string"}]},{"pwStepLine":16,"gherkinStepLine":29,"keywordType":"Outcome","textWithKeyword":"And the first tab should never have shown \"alice\" with gaearon's profile or notice","stepMatchArguments":[{"group":{"start":38,"value":"\"alice\"","children":[{"start":39,"value":"alice","children":[{}]},{"children":[{}]}]},"parameterTypeName":"string"}]},{"pwStepLine":17,"gherkinStepLine":30,"keywordType":"Outcome","textWithKeyword":"And the first tab should have logged no React errors","stepMatchArguments":[]}]},
]; // bdd-data-end