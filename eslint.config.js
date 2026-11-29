import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['**/dist/**', '**/node_modules/**', '**/target/**', '**/.astro/**'] },
  ...tseslint.configs.recommended,
);
