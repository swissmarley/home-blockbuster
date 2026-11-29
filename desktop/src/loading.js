if (new URLSearchParams(location.search).get('state') === 'error') {
  document.body.classList.add('error');
  document.getElementById('status').textContent =
    'The server is not running. Open Settings or Restart Server from the Home Blockbuster icon in the menu bar or system tray.';
}
