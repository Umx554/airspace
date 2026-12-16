def compute_backoff(self, attempt, base_delay=0.5):
    if attempt is None or not self.enabled:
        return None
    return min(base_delay * 2 ** attempt, MAX_BACKOFF)
