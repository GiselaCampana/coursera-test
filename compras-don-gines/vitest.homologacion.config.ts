import { defineConfig } from 'vitest/config';
import path from 'node:path';

/**
 * La prueba de punta a punta con Ventas y Caja.
 *
 * Va en su propia configuración, y no en la suite, porque necesita **otra
 * aplicación levantada**: un servidor de Ventas en `homologacion` y las
 * variables que lo apuntan. En el CI no hay ninguno, así que la suite de
 * siempre no la incluye y acá no se agrega nada que corra solo.
 */
export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/homologacion/**/*.test.ts'],
    globals: false,
    testTimeout: 120_000,
    hookTimeout: 120_000,
    fileParallelism: false,
    globalSetup: ['./tests/integration/setup.ts'],
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
      'server-only': path.resolve(__dirname, './tests/stubs/server-only.ts'),
    },
  },
});
