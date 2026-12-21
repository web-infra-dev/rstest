import { define } from 'rstack';
import { singleNodeLibConfig } from '../../scripts/rslibConfig.ts';

define.extends([singleNodeLibConfig]);

define.lib({
  exports: {
    custom: {
      './package.json': './package.json',
    },
  },
});
