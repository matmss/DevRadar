import React from 'react';
import { StatusBar } from 'react-native';

import Routes from './src/routes'
import { SessionProvider } from './src/SessionContext';

// `props` are the root component's initial props from the native side: always empty, except in an
// E2E test build (src/services/e2eLaunchSession.js).
export default function App(props) {
  return (
    <SessionProvider launchProps={props}>
      <StatusBar barStyle="light-content" backgroundColor="#7D40E7" />
      <Routes />
    </SessionProvider>
  );
}
