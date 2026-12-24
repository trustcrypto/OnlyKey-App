import { describe, it, expect } from 'vitest';
import {
  KEYBOARD_LAYOUTS,
  isDuoNoPinVersion,
  NEXTKEY_AFTER_OTP_OPTIONS,
  MFA_TYPE_GOOGLE_AUTH,
  MFA_TYPE_YUBI_OTP,
  HMAC_CHALLENGE_PRESS_REQUIRED,
  HMAC_CHALLENGE_NO_PRESS,
  deviceTypeFromProductId,
} from '../firmwareConstants';
import { DeviceType } from '../types';

describe('firmwareConstants', () => {
  it('maps keyboard layouts to keylayouts.h values', () => {
    expect(KEYBOARD_LAYOUTS.find((l) => l.label === 'French')?.value).toBe(0x06);
    expect(KEYBOARD_LAYOUTS.find((l) => l.label === 'German')?.value).toBe(0x09);
    expect(KEYBOARD_LAYOUTS.find((l) => l.label === 'United Kingdom')?.value).toBe(0x16);
    expect(KEYBOARD_LAYOUTS.find((l) => l.label === 'Spanish')?.value).toBe(0x12);
  });

  it('detects DUO no-PIN from version suffix per okcore/OnlyKeyComm', () => {
    expect(isDuoNoPinVersion('3.0.0-prod-n')).toBe(true);
    expect(isDuoNoPinVersion('3.0.0-prod-p')).toBe(false);
  });

  it('encodes NEXTKEY3 after-OTP options per okcore.cpp case 6', () => {
    expect(NEXTKEY_AFTER_OTP_OPTIONS.map((o) => o.value)).toEqual(['0', '1', '2', '3']);
  });

  it('maps USB PID 0xB001 to bootloader', () => {
    expect(deviceTypeFromProductId(0xb001)).toBe(DeviceType.BOOTLOADER);
    expect(deviceTypeFromProductId(0x0486)).toBe(DeviceType.CLASSIC);
  });

  it('encodes HMAC challenge mode as firmware field 26 bytes', () => {
    expect(HMAC_CHALLENGE_PRESS_REQUIRED).toBe(0);
    expect(HMAC_CHALLENGE_NO_PRESS).toBe(1);
  });

  it('encodes TFATYPE as firmware MFA first-byte codes', () => {
    expect(MFA_TYPE_GOOGLE_AUTH).toBe('g');
    expect(MFA_TYPE_GOOGLE_AUTH.charCodeAt(0)).toBe(103);
    expect(MFA_TYPE_YUBI_OTP).toBe('Y');
    expect(MFA_TYPE_YUBI_OTP.charCodeAt(0)).toBe(89);
  });
});