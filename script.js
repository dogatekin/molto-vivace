var playlists = [];
var trackList = [];
var remaining;
var deviceID;
var correctAnswer;
var correctButton;
var correct = 0;
var total = 0;
var start;
var timeInterval;
var player;
var totalTime = 0;
var numOptions;
var numSongs;
var hardmode;
var gameId = 0; // bumped on every new game / back to menu, so stale callbacks stop
var nextSongTimeout;
var songPlaying = false;

var _token;
var userId;

const authEndpoint = 'https://accounts.spotify.com/authorize';
const tokenEndpoint = 'https://accounts.spotify.com/api/token';

// Replace with your app's client ID, redirect URI and desired scopes.
// Both redirect URIs must be registered in the Spotify developer dashboard.
// Spotify no longer accepts "localhost" (use 127.0.0.1) and only allows plain
// http for loopback addresses.
const clientId = '96e1183ff4d14390a4afd7902e2ac80d';
const redirectUri = window.location.hostname === '127.0.0.1'
    ? 'http://127.0.0.1:5500/index.html' // local
    : 'https://dogatekin.github.io/molto-vivace/'; // online
const scopes = [
    'streaming',
    'user-read-email',
    'user-read-private',
    'user-modify-playback-state',
    'playlist-read-private',
    'playlist-read-collaborative'
];

// ---------- Authorization Code with PKCE ----------
// (Spotify removed the implicit grant flow, response_type=token, in Nov 2025.)

function randomString(length) {
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    const values = crypto.getRandomValues(new Uint8Array(length));
    return Array.from(values, v => chars[v % chars.length]).join('');
}

async function codeChallenge(verifier) {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
    return btoa(String.fromCharCode(...new Uint8Array(digest)))
        .replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

async function redirectToSpotify() {
    const verifier = randomString(64);
    const state = randomString(16);
    localStorage.setItem('code_verifier', verifier);
    localStorage.setItem('auth_state', state);

    const params = new URLSearchParams({
        client_id: clientId,
        response_type: 'code',
        redirect_uri: redirectUri,
        scope: scopes.join(' '),
        code_challenge_method: 'S256',
        code_challenge: await codeChallenge(verifier),
        state: state,
        show_dialog: 'true'
    });
    window.location = `${authEndpoint}?${params}`;
}

function saveToken(data) {
    localStorage.setItem('access_token', data.access_token);
    localStorage.setItem('expires_at', Date.now() + data.expires_in * 1000);
    if (data.refresh_token) {
        localStorage.setItem('refresh_token', data.refresh_token);
    }
    return data.access_token;
}

async function requestToken(body) {
    const response = await fetch(tokenEndpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ client_id: clientId, ...body })
    });
    if (!response.ok) {
        throw new Error(`Token request failed: ${response.status} ${await response.text()}`);
    }
    return saveToken(await response.json());
}

async function getToken() {
    const params = new URLSearchParams(window.location.search);

    // Returning from Spotify: exchange the code for a token
    if (params.has('code') || params.has('error')) {
        const code = params.get('code');
        const error = params.get('error');
        const stateOk = params.get('state') === localStorage.getItem('auth_state');
        const verifier = localStorage.getItem('code_verifier');
        localStorage.removeItem('auth_state');
        localStorage.removeItem('code_verifier');
        // Clean the code out of the address bar
        window.history.replaceState({}, document.title, window.location.pathname);

        if (error) {
            throw new Error(`Spotify authorization failed: ${error}`);
        }
        if (stateOk && verifier) {
            return requestToken({
                grant_type: 'authorization_code',
                code: code,
                redirect_uri: redirectUri,
                code_verifier: verifier
            });
        }
    }

    // Reuse a stored token while it's valid, refresh it if it expired
    const stored = localStorage.getItem('access_token');
    const expiresAt = Number(localStorage.getItem('expires_at'));
    if (stored && Date.now() < expiresAt - 60 * 1000) {
        return stored;
    }
    const refreshToken = localStorage.getItem('refresh_token');
    if (refreshToken) {
        try {
            return await requestToken({ grant_type: 'refresh_token', refresh_token: refreshToken });
        } catch (e) {
            console.warn(e);
            localStorage.removeItem('refresh_token');
        }
    }

    // No usable token: go log in
    await redirectToSpotify();
    return new Promise(() => {}); // page is navigating away
}

function showError(message) {
    console.error(message);
    let el = document.createElement("p");
    el.className = "error";
    el.style.color = "darkred";
    el.textContent = message;
    document.getElementById("test").appendChild(el);
}

$(document).ajaxError(function (event, xhr, settings) {
    let detail = xhr.responseJSON && xhr.responseJSON.error
        ? (xhr.responseJSON.error.message || xhr.responseJSON.error)
        : xhr.statusText;
    showError(`Spotify API error ${xhr.status} (${settings.type} ${settings.url.split('?')[0]}): ${detail}`);
    if (xhr.status === 401) {
        // Token was rejected: forget it so a reload logs in again
        localStorage.removeItem('access_token');
        localStorage.removeItem('expires_at');
    }
});

// Count messages from the SDK's hidden playback frame (for diagnostics)
var sdkFrameMessages = 0;
window.addEventListener('message', e => {
    if (e.origin === 'https://sdk.scdn.co') {
        sdkFrameMessages++;
    }
});

var resolvePlayerReady;
const playerReady = new Promise(resolve => { resolvePlayerReady = resolve; });

const tokenPromise = getToken().then(token => {
    _token = token;
    return token;
}).catch(e => {
    console.error(e);
    document.getElementById('menu').innerHTML =
        `Couldn't log in to Spotify (${e.message}). <a href="${window.location.pathname}">Try again</a>.`;
    throw e;
});

tokenPromise.then(getPlaylists);

// Set up the Web Playback SDK
window.onSpotifyWebPlaybackSDKReady = async () => {
    await tokenPromise;

    // Diagnostics, shown if the player never becomes ready
    let sdkAskedForToken = false;
    let connectResult = 'pending';
    let playerReported = false;

    player = new Spotify.Player({
        name: 'Molto Vivace',
        getOAuthToken: cb => {
            sdkAskedForToken = true;
            getToken().then(token => {
                _token = token;
                cb(token);
            });
        }
    });

    function playerError(message) {
        playerReported = true;
        showError(message);
    }

    // Error handling
    player.on('initialization_error', e => playerError(`Spotify player couldn't start in this browser: ${e.message}`));
    player.on('authentication_error', e => playerError(`Spotify player authentication failed: ${e.message}`));
    player.on('account_error', e => playerError(`Spotify player account error (playback needs Spotify Premium): ${e.message}`));
    player.on('playback_error', e => showError(`Spotify playback error: ${e.message}`));
    player.on('autoplay_failed', () => showError('The browser blocked autoplay. Click somewhere on the page and try again.'));
    player.on('not_ready', data => playerError(`Spotify player went offline (device ${data.device_id}).`));

    // Ready
    player.on('ready', data => {
        console.log('Ready with Device ID', data.device_id);
        deviceID = data.device_id
        playerReported = true;
        resolvePlayerReady();
    });

    // Connect to the player!
    player.connect().then(ok => { connectResult = ok; });

    setTimeout(async () => {
        if (playerReported) {
            return;
        }
        let drm = await drmSupport();
        let frame = document.querySelector('iframe[src^="https://sdk.scdn.co/embedded"]');
        if (navigator.onLine === false) {
            showError(
                "Your browser reports that it is offline (navigator.onLine is false), so the " +
                "Spotify player is waiting for the connection to come back before it starts. " +
                "This can be caused by a VPN, proxy or network adapter setup, or by the network " +
                "throttling setting in DevTools (Network tab) being set to Offline."
            );
        }
        if (frame && sdkFrameMessages === 0) {
            showError(
                "The Spotify player's hidden frame (sdk.scdn.co) never loaded. This is usually " +
                "an ad, tracker or privacy blocker extension. Allow this site in it, or try a " +
                "private/incognito window, then reload."
            );
        }
        showError(
            "The Spotify player hasn't started after 15 seconds. " +
            `Diagnostics: SDK asked for login token: ${sdkAskedForToken ? 'yes' : 'no'}; ` +
            `connect() result: ${connectResult}; SDK frame present: ${frame ? 'yes' : 'no'}; ` +
            `messages from SDK frame: ${sdkFrameMessages}; DRM support: ${drm}; ` +
            `online: ${navigator.onLine}; ` +
            `network estimate: ${navigator.connection ? navigator.connection.effectiveType + ', ' + navigator.connection.rtt + ' ms' : 'n/a'}; ` +
            `browser: ${navigator.userAgent}`
        );
    }, 15000);
}

// The SDK needs encrypted media (DRM) support to play anything
async function drmSupport() {
    const config = [{
        initDataTypes: ['cenc'],
        audioCapabilities: [{ contentType: 'audio/mp4; codecs="mp4a.40.2"' }]
    }];
    let found = [];
    for (let system of ['com.widevine.alpha', 'com.apple.fps', 'com.microsoft.playready']) {
        try {
            await navigator.requestMediaKeySystemAccess(system, config);
            found.push(system);
        } catch (e) { }
    }
    return found.length ? found.join(', ') : 'none';
}

// Play a specified track on the Web Playback SDK's device ID
function play(device_id, uri) {
    $.ajax({
        url: "https://api.spotify.com/v1/me/player/play?device_id=" + device_id,
        type: "PUT",
        data: `{"uris": ["${uri}"]}`,
        beforeSend: function (xhr) {
            xhr.setRequestHeader('Authorization', 'Bearer ' + _token);
        }
    });
}

function appendPlaylists(newPlaylists) {
    // Since Feb 2026 Spotify only returns the tracks of playlists the user
    // owns or collaborates on, so only offer those.
    playlists = playlists.concat(newPlaylists.filter(p =>
        p && (p.collaborative || (p.owner && p.owner.id === userId))
    ))
}

function getPlaylists() {
    $.ajax({
        async: false,
        url: "https://api.spotify.com/v1/me",
        type: "GET",
        beforeSend: function (xhr) {
            xhr.setRequestHeader('Authorization', 'Bearer ' + _token);
        },
        success: function (data) {
            userId = data.id;
        }
    });

    $.ajax({
        async: false,
        url: "https://api.spotify.com/v1/me/playlists?limit=50",
        type: "GET",
        beforeSend: function (xhr) {
            xhr.setRequestHeader('Authorization', 'Bearer ' + _token);
        },
        success: function (data) {
            let numPlaylists = data.total
            appendPlaylists(data.items);

            for (let i = 1; i < Math.ceil(numPlaylists / 50); i++) {
                $.ajax({
                    async: false,
                    url: `https://api.spotify.com/v1/me/playlists?limit=50&offset=${50*i}`,
                    type: "GET",
                    beforeSend: function (xhr) {
                        xhr.setRequestHeader('Authorization', 'Bearer ' + _token);
                    },
                    success: function (data) {
                        appendPlaylists(data.items);
                    }
                });
            }

            createMenu();
        }
    });
}

function createMenu() {
    var menu = document.getElementById("menu");

    if (playlists.length === 0) {
        showError("No playlists found that you own or collaborate on. Spotify only shares the songs of those playlists now, so copy one into a playlist of your own to quiz yourself on it.");
        return;
    }

    //Create and append select list
    var selectList = document.createElement("select");
    selectList.setAttribute("id", "selectList");
    selectList.setAttribute("onchange", "selectPlaylist();")
    selectList.setAttribute("onFocus", "this.selectedIndex = -1;")
    menu.appendChild(selectList);

    //Create and append the options
    for (let playlist of playlists) {
        var option = document.createElement("option");
        option.setAttribute("value", playlist.id);
        let count = (playlist.items || playlist.tracks || {}).total;
        option.text = `${playlist.owner.display_name} – ${playlist.name}` + (count !== undefined ? ` (${count})` : '');
        selectList.appendChild(option);
    }
}

function selectPlaylist() {
    // Must run inside the click, so browsers allow audio to start
    if (player) {
        player.activateElement();
    }

    numOptions = document.getElementById("numOptions").value;
    numSongs = document.getElementById("numSongs").value;
    hardmode = document.getElementById("hardmode").checked;

    document.getElementById("form").style.display = "none";
    document.getElementById("backButton").style.display = "";

    let selectList = document.getElementById("selectList");
    let selectedPlaylist = selectList.options[selectList.selectedIndex].value;

    gameId++;
    trackList = [];
    document.getElementById("menu").innerHTML = "Loading songs…";
    getTracks(selectedPlaylist, gameId);
}

function backToMenu() {
    // Invalidate anything still pending from the current game
    gameId++;
    clearTimeout(nextSongTimeout);
    clearInterval(timeInterval);
    if (player && songPlaying) {
        player.pause();
    }
    songPlaying = false;
    trackList = [];
    remaining = [];

    let test = document.getElementById("test");
    let menu = document.getElementById("menu");
    test.style.textAlign = "";
    menu.style.display = "";
    menu.style.textAlign = "";
    menu.innerHTML = "Choose one of your playlists to start:<br><br>";
    document.getElementById("score").innerHTML = "";
    document.getElementById("time").innerHTML = "";
    document.getElementById("form").style.display = "";
    document.getElementById("backButton").style.display = "none";

    createMenu();
}

function appendTracks(entries) {
    // Playlist entries are now { item: {...} } (previously { track: {...} }).
    // Normalise to { track } and skip episodes, local files and removed tracks.
    for (let entry of entries) {
        let track = entry && (entry.item || entry.track);
        if (track && track.type === 'track' && !track.is_local && track.uri) {
            trackList.push({ track: track });
        }
    }
}

function getTracks(playlist_id, thisGame) {
    $.ajax({
        url: `https://api.spotify.com/v1/playlists/${playlist_id}`,
        type: "GET",
        beforeSend: function (xhr) {
            xhr.setRequestHeader('Authorization', 'Bearer ' + _token);
        },
        success: function (response) {
            if (thisGame !== gameId) {
                return; // went back to the menu meanwhile
            }
            let numTracks = (response.items || response.tracks || {}).total || 0

            for (let i = 0; i < Math.ceil(numTracks / 100); i++) {
                $.ajax({
                    async: false,
                    url: `https://api.spotify.com/v1/playlists/${playlist_id}/items?limit=100&offset=${100*i}`,
                    type: "GET",
                    beforeSend: function (xhr) {
                        xhr.setRequestHeader('Authorization', 'Bearer ' + _token);
                    },
                    success: function (data) {
                        appendTracks(data.items)
                    }
                });
            }

            if (!deviceID) {
                document.getElementById("menu").innerHTML = "Waiting for the Spotify player to start…";
            }
            playerReady.then(() => {
                if (thisGame === gameId) {
                    playGame();
                }
            });
        }
    });
}

function shuffle(a) {
    var j, x, i;
    for (i = a.length - 1; i > 0; i--) {
        j = Math.floor(Math.random() * (i + 1));
        x = a[i];
        a[i] = a[j];
        a[j] = x;
    }
    return a;
}

function sample(choices, n) {
    let samples = []
    let copy = [...choices]

    while (n > 0) {
        let i = Math.floor(Math.random() * copy.length);
        samples.push(copy[i]);
        copy.splice(i, 1);
        n--;
    }

    return samples
}

function playGame() {
    let test = document.getElementById("test")
    let menu = document.getElementById("menu")
    let score = document.getElementById("score")
    let time = document.getElementById("time")

    test.style.textAlign = "center"
    menu.style.display = "inline-block"
    menu.style.textAlign = "left"

    correct = 0
    total = 0
    totalTime = 0
    score.innerHTML = "Score: 0 / 0"
    time.innerHTML = "Time: 0.0"

    remaining = [...trackList]

    if (numSongs == "All") {
        numSongs = remaining.length
    }

    timeInterval = setInterval(timer, 100);

    if (remaining.length > 0 && numSongs > 0) {
        nextSong()
    } else {
        clearInterval(timeInterval)
        menu.innerHTML = "There are no playable songs in this playlist."
    }
}

function nextSong() {
    menu.innerHTML = "<p style='text-align:center;'>Which song is this?<br><br></p>"

    // Get a random song
    let index = Math.floor(Math.random() * remaining.length);
    let current = remaining[index]
    correctAnswer = `${current.track.artists[0].name} – ${current.track.name}`

    // Remove it so we don't see it again
    remaining.splice(index, 1)

    // Get three random choices except the correct one
    if (remaining.length >= numOptions - 1) {
        choices = sample(remaining, numOptions - 1)
    } else {
        copy = [...trackList]
        copy.splice(copy.indexOf(current), 1)
        choices = sample(copy, numOptions - 1)
    }

    // Add correct answer to the choices
    choices.push(current)

    // Shuffle the choices
    shuffle(choices)

    for (let choice of choices) {
        let option = document.createElement("a");
        option.style.width = "100%"
        option.className += "btn btn-lg btn-salmon"
        if (hardmode) {
            option.className += " hoverer"
        }
        option.innerHTML = `${choice.track.artists[0].name} – ${choice.track.name}`

        if (option.innerHTML == correctAnswer) {
            correctButton = option
        }

        option.setAttribute("onclick", "select(this)")
        menu.appendChild(option)

        menu.appendChild(document.createElement("br"))
        menu.appendChild(document.createElement("br"))
    }

    play(deviceID, current.track.uri)
    songPlaying = true

    start = (new Date()).getTime();

    numSongs--;
}

function select(button) {
    if (hardmode) {
        button.style.opacity = "1";
        correctButton.style.opacity = "1";
        correctButton.style.transition = "opacity 0.75s"
    }

    let answer = button.innerHTML

    let now = (new Date()).getTime();
    totalTime += (now - start) / 1000

    if (answer == correctAnswer) {
        button.style.backgroundColor = "rgb(87,181,96)"
        correct++
    } else {
        button.style.backgroundColor = "darkred"
        correctButton.style.backgroundColor = "rgb(87,181,96)"
    }

    total++;

    let thisGame = gameId;
    nextSongTimeout = setTimeout(function () {
        if (thisGame !== gameId) {
            return;
        }
        document.getElementById("score").innerHTML = `Score: ${correct} / ${total}`;

        // Clear and get ready for next song
        while (menu.firstChild) {
            menu.removeChild(menu.firstChild);
        }

        if (remaining.length > 0 && numSongs > 0) {
            nextSong()
        } else {
            clearInterval(timeInterval)

            let time = document.getElementById("time")
            time.innerHTML = `Total time: ${(Math.round((totalTime * 10)) / 10).toFixed(1)}`

            // Keep the player connected so another playlist can be played
            player.pause()
            songPlaying = false

            menu.innerHTML = "<h3>Congratulations!<br></h3>"
        }
    }, 1500)

}

function timer() {
    let now = (new Date()).getTime();
    document.getElementById("time").innerHTML = `Time: ${(Math.round(((now - start) / 1000) * 10) / 10).toFixed(1)}`;
}