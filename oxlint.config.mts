import config from '@iobroker/ox-config';

export default {
    ...config,
    ignorePatterns: [
        '.vscode/',
        'build/',
        '**/*.test.js',
        'test/**/*.js',
        '*.config.mts',
        'admin/words.js',
        'admin/admin.d.ts',
        '**/adapter-config.d.ts',
    ],
};
