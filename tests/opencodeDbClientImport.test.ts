import { expect, test } from 'vitest'
import { OpenCodeDbClient } from '../src/main/usage/opencodeDbClient'

// Guards the Vitest path: `?nodeWorker` resolves to the worker module here, so
// importing the client (directly or through the service) must not start one.
test('imports the client without starting a worker thread', () => {
  expect(typeof OpenCodeDbClient).toBe('function')
  expect(new OpenCodeDbClient()).toBeInstanceOf(OpenCodeDbClient)
})
