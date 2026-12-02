import React from 'react';
import { createNativeStackNavigator } from '@react-navigation/native-stack';
import { ItemDetailScreen } from '../screens/ItemDetailScreen';
import { LoginScreen } from '../screens/LoginScreen';
import { Tabs } from './Tabs';

const Stack = createNativeStackNavigator();

export function RootNavigator() {
  return (
    <Stack.Navigator>
      <Stack.Screen name="Main" component={Tabs} />
      <Stack.Screen name="ItemDetail" component={ItemDetailScreen} />
      <Stack.Screen name="Login" component={LoginScreen} />
    </Stack.Navigator>
  );
}
