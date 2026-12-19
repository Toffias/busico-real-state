import * as migration_20261114_161606_initial from './20261114_161606_initial';
import * as migration_20261219_135002_auth_hardening from './20261219_135002_auth_hardening';

export const migrations = [
  {
    up: migration_20261114_161606_initial.up,
    down: migration_20261114_161606_initial.down,
    name: '20261114_161606_initial',
  },
  {
    up: migration_20261219_135002_auth_hardening.up,
    down: migration_20261219_135002_auth_hardening.down,
    name: '20261219_135002_auth_hardening'
  },
];
