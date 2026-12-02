import React from 'react';
import { Text, TouchableOpacity } from 'react-native';
import { useAuth } from '../context/AuthContext';

export function LoginScreen() {
  // Comes from App-wide code through a context.
  const { refresh } = useAuth();

  const signIn = async () => {
    await refresh();
  };

  return (
    <TouchableOpacity onPress={signIn}>
      <Text>Sign in</Text>
    </TouchableOpacity>
  );
}
