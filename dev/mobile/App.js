import React from 'react';
import { StatusBar } from 'react-native';

import Routes from './src/routes'
import { SessionProvider } from './src/SessionContext';
import { colors } from './src/theme';

export default function App() {
  return (
    <SessionProvider>
      <StatusBar barStyle="light-content" backgroundColor={colors.primary} />
      <Routes />
    </SessionProvider>
  );
}
