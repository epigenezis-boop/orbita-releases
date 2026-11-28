'use strict';

const DiscoveryCopy = (() => {
  const providers = { musicbrainz: 'MusicBrainz', listenbrainz: 'ListenBrainz', zvuk: 'Звук' };
  const errors = {
    'cancelled': ['Поиск отменён.', 'Search cancelled.'],
    'network': ['Проверь подключение к сети или системный прокси.', 'Check your network or system proxy.'],
    'timeout': ['Сервис не ответил вовремя. Повтори позже.', 'The service timed out. Try again later.'],
    'rate-limited': ['Сервис ограничил частоту запросов. Подожди и повтори.', 'Rate limit reached. Wait before trying again.'],
    'unavailable': ['Сервис временно недоступен. Повтори позже.', 'The service is temporarily unavailable. Try again later.'],
    'invalid-response': ['Сервис вернул ответ неизвестного формата.', 'The service returned an unexpected response.'],
    'request-rejected': ['Сервис отклонил запрос.', 'The service rejected the request.'],
    'token-required': ['Нужен токен. Добавь его в настройках Orbita Alpha.', 'A token is required. Add it in Orbita Alpha settings.'],
    'denied': ['Сервис отклонил авторизацию. Проверь подключение в настройках.', 'Authorization was rejected. Check the connection in settings.'],
    'verification': ['Звук запросил проверку сайта. Открой настройки и подключи сессию.', 'Zvuk requested website verification. Open settings and reconnect your session.'],
    'invalid-token': ['Токен не принят. Проверь его в настройках ListenBrainz.', 'The token was rejected. Check it in ListenBrainz settings.'],
    'secure-storage-unavailable': ['Защищённое хранилище недоступно. Сохранение токена отключено.', 'Secure storage is unavailable. Saving tokens is disabled.'],
    'credential-storage': ['Не удалось прочитать или сохранить защищённый токен.', 'Could not read or save the encrypted token.'],
    'credential-busy': ['Дождись завершения проверки.', 'Wait until the connection check finishes.'],
    'feedback-storage': ['Не удалось прочитать или сохранить локальные оценки.', 'Could not read or save local feedback.'],
    'graph-unavailable': ['Музыкальная база недоступна. Подборка работает, но знания не сохраняются.', 'The music graph is unavailable. Recommendations still work, but knowledge is not saved.'],
    'graph-storage': ['Не удалось сохранить данные в музыкальную базу. Подборка не затронута.', 'Could not save to the music graph. The recommendations are unaffected.'],
    'taste-insufficient': ['Недостаточно данных для профиля вкуса. Подборка осталась без изменений.', 'Not enough listening data for a taste profile. Recommendations are unchanged.'],
    'taste-unavailable': ['Профиль вкуса временно недоступен. Подборка осталась без изменений.', 'The taste profile is temporarily unavailable. Recommendations are unchanged.'],
    'invalid-seeds': ['Укажи от одного до четырёх разных исполнителей.', 'Choose one to four distinct artists.'],
    'invalid-track': ['Этот вариант больше недоступен. Обнови подборку.', 'This match is no longer available. Refresh the recommendations.'],
    'no-report': ['Сначала получи подборку.', 'Generate recommendations first.'],
    'internal': ['Действие не завершено. Повтори позже.', 'The action could not be completed. Try again later.'],
  };

  function pair(ru, en) { return OrbitaI18n.getLanguage() === 'en' ? en : ru; }

  function error(value) {
    const [first, second] = String(value).split(':', 2);
    const provider = second && providers[first] ? pair(providers[first], first === 'zvuk' ? 'Zvuk' : providers[first]) : '';
    const code = first === 'graph' || first === 'taste' ? first + '-' + second : (provider ? second : first);
    const message = pair(...(errors[code] || errors.internal));
    return provider ? provider + ' · ' + message : message;
  }

  const tasteReasons = {
    artist_positive: ['Знакомый предпочитаемый исполнитель', 'Preferred artist'],
    artist_negative: ['Исполнитель в отрицательных предпочтениях', 'Negative artist preference'],
    genre_affinity: ['Жанровая близость к профилю', 'Genre affinity'],
    tag_affinity: ['Близость по тегам', 'Tag affinity'],
    new_artist: ['Новый исполнитель для открытия', 'New artist to discover'],
    known_artist: ['Уже знакомый исполнитель', 'Already known artist'],
    repeat_artist: ['Ограничение повторения исполнителя', 'Repeat artist limit'],
    recording_disliked: ['Запись отмечена отрицательно', 'Recording marked negatively'],
    profile_insufficient: ['Недостаточно данных профиля', 'Insufficient profile data'],
  };

  function tasteReason(code) {
    return pair(...(tasteReasons[code] || [code, code]));
  }

  return { pair, error, tasteReason };
})();
