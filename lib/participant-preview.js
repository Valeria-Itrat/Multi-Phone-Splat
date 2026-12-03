function participantPhone(config) {
  const id = config.participantPreview?.phoneId;
  return id ? (config.phones || []).find(phone => phone.id === id) || null : null;
}

function normalizeParticipantPreview(value, phones, strict = false) {
  const phoneId = value?.phoneId || null;
  if (phoneId && !phones.some(phone => phone.id === phoneId)) {
    if (strict) throw new Error('Choose a participant preview device from Devices, or select None');
    return { phoneId: null };
  }
  return { phoneId };
}

module.exports = { participantPhone, normalizeParticipantPreview };
