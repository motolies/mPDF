// 파일 내용을 읽지 않고 mmap + mincore로 OS 파일 캐시에 올라와 있는 바이트 수를 셉니다.
// 두 번째 인자로 "evict"를 주면 읽기 전용 공유 매핑에 msync(MS_INVALIDATE)를 호출해 캐시된 깨끗한 쪽을 버립니다.
// 매핑이 PROT_READ이므로 파일 내용은 바뀌지 않습니다(vmtouch -e와 같은 방식).
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <fcntl.h>
#include <unistd.h>
#include <sys/mman.h>
#include <sys/stat.h>

// 매핑의 상주 쪽 수를 셉니다.
static size_t resident(void* p, size_t len, char* v, size_t n) {
  if (mincore(p, len, v) != 0) { perror("mincore"); exit(1); }
  size_t r = 0;
  for (size_t i = 0; i < n; i++) if (v[i] & 1) r++;
  return r;
}

// 상주량을 출력하고, 요청 시 캐시를 비운 뒤 다시 출력합니다.
int main(int argc, char** argv) {
  if (argc < 2) { fprintf(stderr, "usage: cachestat <file> [evict]\n"); return 2; }
  int fd = open(argv[1], O_RDONLY);
  if (fd < 0) { perror("open"); return 1; }
  struct stat st;
  fstat(fd, &st);
  void* p = mmap(NULL, st.st_size, PROT_READ, MAP_SHARED, fd, 0);
  if (p == MAP_FAILED) { perror("mmap"); return 1; }
  long pg = getpagesize();
  size_t n = (st.st_size + pg - 1) / pg;
  char* v = malloc(n);
  size_t before = resident(p, st.st_size, v, n);
  size_t after = before;
  int evicted = argc > 2 && strcmp(argv[2], "evict") == 0;
  if (evicted) {
    if (msync(p, st.st_size, MS_INVALIDATE) != 0) perror("msync");
    after = resident(p, st.st_size, v, n);
  }
  printf("{\"file_bytes\":%lld,\"page_size\":%ld,\"total_pages\":%zu,\"resident_before\":%zu,\"resident_after\":%zu,\"evicted\":%s}\n",
         (long long)st.st_size, pg, n, before * pg, after * pg, evicted ? "true" : "false");
  munmap(p, st.st_size);
  close(fd);
  return 0;
}
