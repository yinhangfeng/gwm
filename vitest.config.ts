import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    projects: [
      // packages 下面库使用统一配置
      {
        test: {
          name: 'packages',
          root: '.',
          include: ['packages/**/*.{test,spec}.{ts,tsx}'],
          setupFiles: ['./vitest.setup.ts'],
          // Several suites drive real Git repositories (clone/push/fetch, hundreds of
          // deletions). CI runners are much slower than a dev box, so the 5s default is
          // not a meaningful bound; each test keeps its own logical assertions.
          testTimeout: 60_000,
          hookTimeout: 60_000,
        },
      },
      // 仓库工具脚本的单元测试
      {
        test: {
          name: 'tools',
          root: '.',
          include: ['test/**/*.{test,spec}.{ts,tsx}'],
          setupFiles: ['./vitest.setup.ts'],
        },
      },
    ],
  },
});
