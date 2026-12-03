# SONAR — statki na fali

Gra dla dwóch fizycznych urządzeń z mikrofonem i głośnikiem. Python / FastAPI podaje frontend HTML, CSS i JavaScript. Bez kont, bazy danych, pokoi, WebSocketów i sieciowego przesyłania ruchów. Po załadowaniu strony cała rozgrywka odbywa się w przeglądarkach, przez dźwięk.

## Uruchomienie lokalne na macOS

Otwórz aplikację **Terminal**, skopiuj cały blok poniżej, wklej go i naciśnij Enter. Polecenie pobierze grę z GitHuba, zainstaluje `uv`, Pythona 3.12 i zależności w razie potrzeby, a następnie uruchomi serwer.

```bash
sh <<'SONAR'
set -eu
sonar_dir=$(mktemp -d)
trap 'rm -rf "$sonar_dir"' EXIT
sonar_bin="${XDG_BIN_HOME:-$HOME/.local/bin}"

curl -fsSL https://github.com/jacekblaz/submarine/archive/refs/heads/main.tar.gz -o "$sonar_dir/game.tar.gz"
tar -xzf "$sonar_dir/game.tar.gz" -C "$sonar_dir"

if [ ! -x "$sonar_bin/uv" ]; then
  curl -fsSL https://astral.sh/uv/install.sh -o "$sonar_dir/install-uv.sh"
  UV_INSTALL_DIR="$sonar_bin" UV_NO_MODIFY_PATH=1 sh "$sonar_dir/install-uv.sh"
fi

cd "$sonar_dir/submarine-main"
"$sonar_bin/uv" run --python 3.12 --with-requirements requirements.txt -- \
  python -m uvicorn app.main:app --host 127.0.0.1 --port 8000
SONAR
```

Gdy Terminal pokaże komunikat `Uvicorn running`, otwórz [grę w przeglądarce](http://localhost:8000). Zostaw Terminal otwarty podczas gry. Naciśnij **Ctrl+C**, aby zatrzymać serwer.

**Telefon pod adresem `http://192.168.…` nie dostanie dostępu do mikrofonu.** Dla dwóch urządzeń użyj domeny z poprawnym HTTPS. Nie trzeba żadnego backendu do synchronizacji stanu.

## Wdrożenie na zwykłym serwerze

Przykładowo: VPS, domena z rekordem DNS skierowanym na VPS i Caddy jako reverse proxy.

```bash
docker build -t sonar .
docker run -d --name sonar --restart unless-stopped -p 127.0.0.1:8000:8000 sonar
```

Zmień `statki.example.com` na własną domenę w `deploy/Caddyfile`, skopiuj konfigurację do Caddy i przeładuj usługę. Caddy obsługuje HTTPS; porty 80 i 443 muszą być dostępne. Backend ma endpoint kontrolny `GET /healthz`. Możesz też uruchomić Uvicorn jako usługę systemd bez Dockera. Zaufanie do nagłówków proxy ogranicz do własnego reverse proxy.

## Jak grać

1. Otwórz tę samą stronę na dwóch urządzeniach. Na początek ustaw je około 0,5–1 m od siebie w spokojnym pomieszczeniu. Włącz głośniki, bez słuchawek.
2. Rozstaw flotę. Wybierz statek z listy, potem kliknij jego początek na swojej planszy. Obrót przyciskiem lub klawiszem **R**. Ponowne wybranie ustawionego statku pozwala go przenieść. Można też wylosować całą flotę.
3. Obie osoby klikają **READY / MIC ON** i zezwalają przeglądarce na mikrofon. Samo uruchomienie mikrofonu niczego nie nadaje.
4. Ustalcie **werbalnie**, kto zaczyna. Jedna osoba klika **I START**, druga **OPPONENT STARTS**. Nie wybierajcie pierwszego ruchu jednocześnie.
5. Gracz w swojej turze wybiera współrzędne na prawej planszy i klika **FIRE**. Ruchy są naprzemienne, także po trafieniu. Pełna wymiana strzał → wynik → potwierdzenie trwa około 12–13 sekund.
6. Trafione urządzenie odtwarza wybuch, a po nim wysyła wynik. Plansza przeciwnika pozostaje tajna. Po zatopieniu wszystkich 10 statków gra ogłasza wynik.
7. Jeśli sygnał zginie, gra automatycznie ponawia strzał lub wynik do dwóch razy. Nadal można użyć **REPEAT SHOT** albo **REPEAT RESULT**.

Flota klasyczna: `[4,3,3,2,2,2,1,1,1,1]` — 20 pól. Statki nie stykają się, także po skosie. Przy nowej bitwie **obie osoby** rozpoczynają nową grę na swoim urządzeniu.

## Protokół dźwiękowy

- Modulacja **4-FSK**: 1200, 1600, 2000, 2400 Hz. Każdy ton koduje 2 bity.
- Symbol: 60 ms tonu z łagodną obwiednią + 40 ms przerwy. Synchronizacja: 160 ms przy 3000 Hz.
- Ramka 10 bajtów: wersja/typ, losowy 16-bitowy identyfikator urządzenia, odbiorca, numer akcji, pole, wynik i **CRC-16/CCITT**. Identyfikator jest lokalny i tymczasowy, nie oznacza konta użytkownika.
- Typy: `SHOT`, `RESULT`, `SONAR_START` oraz 5-bajtowe `RESULT_ACK` z tokenem wyniku i własnym CRC. Wersja ramki `0xE` odrzuca stare pakiety; po aktualizacji odśwież obie strony gry. Pierwszy ruch wiąże dwa urządzenia; następne ramki są adresowane. Rozgrywaj jedną bitwę w danym zasięgu akustycznym.
- Odbiornik **AudioWorklet** stale analizuje mikrofon algorytmem Goertzela w oknach 10 ms, również podczas nadawania. Zegar symboli wyznacza preambuła. Przy maksymalnie dwóch brakujących lub niejednoznacznych symbolach odbiornik przyjmuje dane, jeśli dokładnie jedna kombinacja przechodzi weryfikację CRC. Ramki z identyfikatorem nadawcy są filtrowane po jego numerze, a potwierdzenia po tokenie oczekującego wyniku. Mikrofon nie jest odtwarzany przez głośnik.
- Odbiorca dostaje turę po potwierdzeniu wyniku przez strzelającego. Jeśli wynik zaginie, ponowiony strzał pobiera ten sam wynik z pamięci bez ponownego trafienia i wybuchu. Jeśli zaginie potwierdzenie, powtórzony wynik wywołuje ponowne potwierdzenie.
- Ponowienia czekają, aż odbiornik skończy słuchać trwającej ramki. Po dwóch automatycznych ponowieniach nadal dostępny jest przycisk ręcznego powtórzenia.
- Jeśli obie osoby wybiorą pierwszy ruch, pierwszy odebrany strzał ustala kolejność, o ile odbiorca jeszcze nie strzelił. Jeśli obie już strzeliły, gra pokazuje konflikt: trzeba rozpocząć nową bitwę i ustalić jedną osobę zaczynającą.
- Mikrofon jest analizowany lokalnie. Nie ma nagrywania, zapisu audio, transmisji audio przez sieć ani udostępniania ustawienia floty.

## Ograniczenia przeglądarek i akustyki

HTTPS i zgoda na mikrofon są wymagane. Strona musi pozostać na ekranie; aplikacja prosi o Screen Wake Lock tam, gdzie przeglądarka go obsługuje. Zablokowanie ekranu, odebranie telefonu lub przejście do innej aplikacji może zawiesić audio. Wtedy użyj **RESUME MIC**. Nie da się zagwarantować ciągłego nasłuchu w tle na telefonach.

Akustyczna łączność zależy od głośności, odległości, hałasu, echa i przetwarzania mikrofonu przez system. Kod prosi o wyłączenie tłumienia szumu, echa i automatycznej regulacji głośności, ale urządzenie może te ustawienia zignorować. Gra nie zapisuje rozgrywki po odświeżeniu strony.

## Testy

Uruchom testy w katalogu repozytorium. Do testów JavaScript potrzebujesz Node.js 20+, a do testów Pythona użyj `uv` zainstalowanego przez polecenie powyżej.

```bash
npm test
"${XDG_BIN_HOME:-$HOME/.local/bin}/uv" run --python 3.12 --with-requirements requirements.txt -- \
  python -m unittest discover -s tests -p 'test_*.py'
```

Testy obejmują poprawność floty, pełną rozgrywkę, ręczne odzyskanie zgubionego wyniku i strzału, odrzucanie starych ramek, idempotencję, CRC, odrzucanie własnego echa i dekodowanie PCM 44,1/48 kHz z szumem, pogłosem, syntetycznymi zakłóceniami podobnymi do mowy, przesunięciem początku i różnicą zegarów. Testy syntetyczne nie zastępują próby na dwóch fizycznych urządzeniach — to wymagany ostatni test przed uznaniem danego zestawu sprzętu za sprawdzony.

Sekcja **Audio diagnostics** pokazuje wybrany mikrofon, ustawienia przetwarzania oraz liczniki odebranych i odrzuconych pakietów; nie zapisuje dźwięku.

## Pliki

- `app/main.py`: backend i nagłówki przeglądarki.
- `app/static/game.mjs`: flota, strzały, tury, ręczne powtórzenia i wynik gry.
- `app/static/protocol.mjs`: ramki, CRC, synteza dźwięku i dekoder.
- `app/static/sonar.mjs`: obszary nasłuchu, rytm skanowania i wybór jednostek do pojedynku.
- `app/static/receiver-worklet.mjs`: ciągły odbiór poza głównym wątkiem interfejsu.
- `app/static/audio.mjs`: mikrofon, kolejka nadawania, wybuch i kontrola sesji audio.
- `app/static/app.mjs`, `index.html`, `style.css`: angielski, responsywny interfejs.

## Sonar — pojedynek na słuch

Każdy gracz ma **3 użycia sonaru na grę**. Kliknij własny niezatopiony okręt w swojej turze. Zużyjesz ładunek i wykonasz skan zamiast strzału. Po nadaniu sygnału startowego na obu urządzeniach zaczyna się **10-sekundowy** skan. Po jego zakończeniu turę ma obrońca.

- **Atakujący:** wiązka przeczesuje planszę najpierw szerokimi pasami, potem mniejszymi obszarami. Twój głośnik wysyła krótki ping, a głośnik przeciwnika odpowiada metalicznym echem, jeśli w oświetlonym obszarze jest aktywny cel. Naciśnij **spację** lub **MARK ECHO**, aby zapisać aktualny obszar. Masz dwa znaczniki na skan. Obszary zostają na twojej planszy według twojego wyboru, bez potwierdzania trafności.
- **Obrońca:** kliknij dowolne pole podświetlonej jednostki, żeby ją zanurzyć. Gra wybiera losowo do czterech niezatopionych okrętów. Zanurzenie przed wysłaniem echa ucisza okręt w danym i kolejnych obszarach. Jeśli ukryjesz wszystkie, reszta skanu przebiega w ciszy.

Ramka startowa nie zawiera pozycji statków. Oba urządzenia prowadzą wiązkę według wspólnego harmonogramu od końca ramki. Echo jest odtwarzane lokalnie przez obrońcę. W razie zagłuszenia sygnału startowego atakujący może użyć **REPEAT SONAR** po zakończeniu odliczania. Powtórzenie nie zużywa ładunku, a duplikat jest ignorowany po stronie obrońcy.

## Interfejs

Na początku gry pojawia się krótka instrukcja sonaru; można go ponownie otworzyć przyciskiem **SONAR [?]**. Przełącznik **LIGHTS ON / OFF** na górze zmienia czerwone podświetlenie na prawie całkowitą ciemność. Ustawienie światła jest zapamiętywane lokalnie. Ten sam przełącznik jest dostępny w popupie. Styl używa lokalnej czcionki Silkscreen (licencja w `app/static/fonts/OFL.txt`), pikselowych elementów i czerwonej palety. Dziennik i diagnostyka są zwinięte pod **LOG**.
